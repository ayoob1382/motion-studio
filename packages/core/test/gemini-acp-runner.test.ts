import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent } from '@motion-studio/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { GeminiAcpRunner } from '../src/agent/gemini-acp-runner.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-gemini-acp.mjs', import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('GeminiAcpRunner', () => {
  it('initializes ACP, creates a session, streams text and completes a prompt', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-'));
    dirs.push(cwd);
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'Say hello' },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
    expect(events).toContainEqual({ kind: 'session', sessionId: 'fake-session-1' });
    expect(events).toContainEqual({ kind: 'text', text: 'Hello from fake ACP' });
    expect(events).toContainEqual({ kind: 'result', ok: true, sessionId: 'fake-session-1' });
  });

  it('refuses launcher policy inputs it cannot enforce yet', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-policy-'));
    dirs.push(cwd);
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'hello', mcpConfigPath: '/private/run.mcp.json', allowedTools: ['Read'] },
      () => {},
    );
    await expect(run.done).resolves.toMatchObject({
      status: 'failed',
      startFailed: true,
      error: expect.stringContaining('MCP configuration'),
    });
  });

  it('fails closed when the project folder is missing', async () => {
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd: join(tmpdir(), 'does-not-exist-motion-studio'), prompt: 'hello' },
      () => {},
    );
    await expect(run.done).resolves.toMatchObject({ status: 'failed', startFailed: true });
  });
});
