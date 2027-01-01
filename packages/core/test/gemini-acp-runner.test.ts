import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  it('declares provider lifecycle capabilities independently of Claude', () => {
    const runner = new GeminiAcpRunner([process.execPath, FAKE]);
    expect(runner.accountLease).toBe('none');
    expect(runner.liveControl).toBe('none');
  });

  it('fails closed when the launcher supplies an execution isolation policy the runner cannot enforce yet', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-isolation-required-'));
    dirs.push(cwd);
    const filesystemPolicy = {
      projectRoot: cwd, readRoots: [cwd], writeRoots: [cwd],
      denyReadFiles: [], denyReadDirs: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
      allowNetwork: true,
    };
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start({
      cwd,
      prompt: 'hello',
      filesystemPolicy,
      executionIsolation: {
        filesystem: filesystemPolicy,
        network: {
          providerEgress: { mode: 'deny-until-configured', allowedDomains: [] },
          jobEgress: { mode: 'allowlist', allowedDomains: ['registry.npmjs.org'] },
        },
      },
    }, () => {});
    await expect(run.done).resolves.toMatchObject({
      status: 'failed',
      startFailed: true,
      error: expect.stringContaining('provider-neutral execution isolation policy'),
    });
  });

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

  it('resumes an existing ACP session instead of creating a new one', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-resume-'));
    dirs.push(cwd);
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'Continue the existing session', resumeSessionId: 'existing-session-1' },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'existing-session-1' });
    expect(events).toContainEqual({ kind: 'session', sessionId: 'existing-session-1' });
    expect(events).toContainEqual({ kind: 'text', text: 'Hello from fake ACP' });
  });

  it('allows a full agent turn to outlive the shorter ACP handshake timeout', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-long-turn-'));
    dirs.push(cwd);
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE], {
      requestTimeoutMs: 500,
      turnTimeoutMs: 2000,
    }).start(
      { cwd, prompt: 'slow-prompt' },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
    expect(events).toContainEqual({ kind: 'text', text: 'Slow prompt completed' });
  });

  it('rejects native ACP permission requests instead of auto-approving tools', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-permission-'));
    dirs.push(cwd);
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'permission-check' },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(events).toContainEqual({ kind: 'text', text: 'PERMISSION:cancelled' });
    expect(JSON.stringify(events)).not.toContain('echo unsafe');
  });
  it('allows only an exactly identified studio MCP tool present in the job allowlist', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-mcp-permission-'));
    dirs.push(cwd);
    const mcpConfigPath = join(cwd, 'run.mcp.json');
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { studio: {
      type: 'stdio', command: process.execPath, args: [FAKE],
      env: { MOTION_STUDIO_BRIDGE_TOKEN_FILE: 'private-token-file', MOTION_STUDIO_TOOLS: 'report_progress' },
    } } }));
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'mcp-permission-check', mcpConfigPath },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(events).toContainEqual({ kind: 'text', text: 'PERMISSION:selected' });
  });

  it('denies MCP permission requests when structured server/tool metadata is missing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-mcp-no-meta-'));
    dirs.push(cwd);
    const mcpConfigPath = join(cwd, 'run.mcp.json');
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { studio: {
      type: 'stdio', command: process.execPath, args: [FAKE],
      env: { MOTION_STUDIO_BRIDGE_TOKEN_FILE: 'private-token-file', MOTION_STUDIO_TOOLS: 'report_progress' },
    } } }));
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'mcp-permission-missing-meta', mcpConfigPath },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(events).toContainEqual({ kind: 'text', text: 'PERMISSION:cancelled' });
  });

  it('denies MCP requests for unlisted tools and other servers', async () => {
    for (const prompt of ['mcp-permission-unlisted', 'mcp-permission-other-server', 'mcp-permission-foreign-session']) {
      const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-mcp-invalid-'));
      dirs.push(cwd);
      const mcpConfigPath = join(cwd, 'run.mcp.json');
      await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { studio: {
        type: 'stdio', command: process.execPath, args: [FAKE],
        env: { MOTION_STUDIO_BRIDGE_TOKEN_FILE: 'private-token-file', MOTION_STUDIO_TOOLS: 'report_progress' },
      } } }));
      const events: AgentEvent[] = [];
      const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
        { cwd, prompt, mcpConfigPath },
        (event) => events.push(event),
      );
      await expect(run.done).resolves.toMatchObject({ status: 'succeeded' });
      expect(events).toContainEqual({ kind: 'text', text: 'PERMISSION:cancelled' });
    }
  });

  it('passes only the launcher-generated job MCP server through ACP without exposing its token-file value in events', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-mcp-'));
    dirs.push(cwd);
    const mcpConfigPath = join(cwd, 'run.mcp.json');
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { studio: {
      type: 'stdio', command: process.execPath, args: [FAKE],
      env: { MOTION_STUDIO_BRIDGE_TOKEN_FILE: 'private-token-file', MOTION_STUDIO_TOOLS: 'report_progress' },
    } } }));
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'Use the provided studio tools', mcpConfigPath, permissionPromptTool: 'mcp__studio__approve' },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded' });
    expect(events).toContainEqual({ kind: 'text', text: 'MCP:studio:true:true' });
    expect(JSON.stringify(events)).not.toContain('private-token-file');
  });

  it('rejects MCP servers other than the launcher-scoped studio server', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-untrusted-mcp-'));
    dirs.push(cwd);
    const mcpConfigPath = join(cwd, 'run.mcp.json');
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { untrusted: {
      type: 'stdio', command: process.execPath, args: [], env: {},
    } } }));
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'hello', mcpConfigPath },
      () => {},
    );
    await expect(run.done).resolves.toMatchObject({
      status: 'failed', startFailed: true,
      error: expect.stringContaining('only the launcher-scoped studio MCP server'),
    });
  });
  it('refuses all native tool grants, denials and extra read roots until policy parity exists', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-policy-rules-'));
    dirs.push(cwd);
    for (const policy of [
      { allowedTools: ['Read'] },
      { disallowedTools: ['Write'] },
      { addDirs: [join(cwd, 'linked-codebase')] },
    ]) {
      const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
        { cwd, prompt: 'hello', ...policy },
        () => {},
      );
      await expect(run.done).resolves.toMatchObject({
        status: 'failed',
        startFailed: true,
        error: expect.stringMatching(/allowed tool rules|denied tool rules|additional read directories/),
      });
    }
  });

  it('routes ACP filesystem reads and writes through the host-enforced job policy', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-filesystem-policy-'));
    dirs.push(cwd);
    await writeFile(join(cwd, 'input.txt'), 'approved input');
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      {
        cwd, prompt: 'filesystem-check',
        filesystemPolicy: {
          projectRoot: cwd, readRoots: [cwd], writeRoots: [cwd],
          denyReadFiles: [], denyReadDirs: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
          allowNetwork: true,
        },
      },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
    expect(events).toContainEqual({ kind: 'text', text: 'FS_READ:approved input' });
    expect(events).toContainEqual({ kind: 'text', text: 'FS_WRITE:ok' });
    const output = await import('node:fs/promises').then(({ readFile }) => readFile(join(cwd, 'output.txt'), 'utf8'));
    expect(output).toBe('written through ACP proxy');
  });

  it('enforces outside-root read denial through the ACP request/response path', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-filesystem-denied-'));
    dirs.push(cwd);
    const outsideDir = await mkdtemp(join(tmpdir(), 'motion-studio-acp-outside-'));
    dirs.push(outsideDir);
    const outsidePath = join(outsideDir, 'secret.txt');
    await writeFile(outsidePath, 'must not be exposed');
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      {
        cwd, prompt: `filesystem-denied-check:${outsidePath}`,
        filesystemPolicy: {
          projectRoot: cwd, readRoots: [cwd], writeRoots: [cwd],
          denyReadFiles: [], denyReadDirs: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
          allowNetwork: true,
        },
      },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
    expect(events.some((event) => event.kind === 'text' && event.text.includes('FS_READ_ERROR:'))).toBe(true);
    expect(JSON.stringify(events)).not.toContain('must not be exposed');
    expect(JSON.stringify(events)).not.toContain(outsidePath);
  });

  it('enforces protected-file read denial through the ACP request/response path', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-filesystem-protected-'));
    dirs.push(cwd);
    const secretPath = join(cwd, 'secret.txt');
    await writeFile(secretPath, 'must not be exposed');
    const events: AgentEvent[] = [];
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      {
        cwd, prompt: `filesystem-denied-check:${secretPath}`,
        filesystemPolicy: {
          projectRoot: cwd, readRoots: [cwd], writeRoots: [cwd],
          denyReadFiles: [secretPath], denyReadDirs: [],
          denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
          allowNetwork: true,
        },
      },
      (event) => events.push(event),
    );
    await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
    expect(events.some((event) => event.kind === 'text' && event.text.includes('FS_READ_ERROR:'))).toBe(true);
    expect(JSON.stringify(events)).not.toContain('must not be exposed');
  });

  it('enforces protected-file, protected-glob, and read-only write denials through the ACP request/response path', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-write-denied-'));
    dirs.push(cwd);
    const protectedFile = join(cwd, 'locked.txt');
    await writeFile(protectedFile, 'original');
    const creativeDir = join(cwd, 'creatives', 'draft');
    const protectedDir = join(cwd, 'protected-area');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(creativeDir, { recursive: true }));
    await import('node:fs/promises').then(({ mkdir }) => mkdir(protectedDir, { recursive: true }));
    const globDenied = join(creativeDir, 'creative.json');
    const dirDenied = join(protectedDir, 'inside.txt');
    await writeFile(globDenied, '{"original":true}');
    await writeFile(dirDenied, 'protected directory');
    const cases = [
      { path: protectedFile, writeRoots: [cwd], denyWriteFiles: [protectedFile], denyWriteDirs: [], denyWriteGlobs: [] },
      { path: globDenied, writeRoots: [cwd], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [join(cwd, 'creatives', '*', 'creative.json')] },
      { path: dirDenied, writeRoots: [cwd], denyWriteFiles: [], denyWriteDirs: [protectedDir], denyWriteGlobs: [] },
      { path: join(cwd, 'readonly.txt'), writeRoots: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [] },
    ];
    for (const item of cases) {
      const events: AgentEvent[] = [];
      const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
        {
          cwd, prompt: `filesystem-write-denied-check:${item.path}`,
          filesystemPolicy: {
            projectRoot: cwd, readRoots: [cwd], writeRoots: item.writeRoots,
            denyReadFiles: [], denyReadDirs: [], denyWriteFiles: item.denyWriteFiles,
            denyWriteDirs: item.denyWriteDirs, denyWriteGlobs: item.denyWriteGlobs,
            allowNetwork: true,
          },
        },
        (event) => events.push(event),
      );
      await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
      expect(events.some((event) => event.kind === 'text' && event.text.includes('FS_WRITE_ERROR:'))).toBe(true);
      expect(JSON.stringify(events)).not.toContain('FS_WRITE:ok');
      expect(JSON.stringify(events)).not.toContain(item.path);
    }
    await expect(import('node:fs/promises').then(({ readFile }) => readFile(protectedFile, 'utf8'))).resolves.toBe('original');
    await expect(import('node:fs/promises').then(({ readFile }) => readFile(globDenied, 'utf8'))).resolves.toBe('{"original":true}');
    await expect(import('node:fs/promises').then(({ readFile }) => readFile(dirDenied, 'utf8'))).resolves.toBe('protected directory');
  });

  it('rejects symlink and hard-linked write targets through the ACP request/response path', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-link-write-'));
    dirs.push(cwd);
    const outsideDir = await mkdtemp(join(tmpdir(), 'motion-studio-acp-link-target-'));
    dirs.push(outsideDir);
    const outsidePath = join(outsideDir, 'important.txt');
    await writeFile(outsidePath, 'must remain unchanged');
    const symlinkPath = join(cwd, 'symlink-target.txt');
    const hardlinkPath = join(cwd, 'hardlink-target.txt');
    await symlink(outsidePath, symlinkPath);
    await link(outsidePath, hardlinkPath);

    for (const target of [symlinkPath, hardlinkPath]) {
      const events: AgentEvent[] = [];
      const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
        {
          cwd, prompt: `filesystem-write-denied-check:${target}`,
          filesystemPolicy: {
            projectRoot: cwd, readRoots: [cwd], writeRoots: [cwd],
            denyReadFiles: [], denyReadDirs: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
            allowNetwork: true,
          },
        },
        (event) => events.push(event),
      );
      await expect(run.done).resolves.toMatchObject({ status: 'succeeded', sessionId: 'fake-session-1' });
      expect(events.some((event) => event.kind === 'text' && event.text.includes('FS_WRITE_ERROR:'))).toBe(true);
      expect(JSON.stringify(events)).not.toContain('FS_WRITE:ok');
      expect(JSON.stringify(events)).not.toContain(outsidePath);
    }

    await expect(import('node:fs/promises').then(({ readFile }) => readFile(outsidePath, 'utf8')))
      .resolves.toBe('must remain unchanged');
  });

  it('fails closed when the job requires network isolation that Gemini ACP cannot enforce', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-network-policy-'));
    dirs.push(cwd);
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      {
        cwd, prompt: 'hello',
        filesystemPolicy: {
          projectRoot: cwd, readRoots: [cwd], writeRoots: [],
          denyReadFiles: [], denyReadDirs: [], denyWriteFiles: [], denyWriteDirs: [], denyWriteGlobs: [],
          allowNetwork: false,
        },
      },
      () => {},
    );
    await expect(run.done).resolves.toMatchObject({
      status: 'failed', startFailed: true,
      error: expect.stringContaining('network isolation policy'),
    });
  });

  it('refuses launcher policy inputs it cannot enforce yet', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'motion-studio-acp-policy-'));
    dirs.push(cwd);
    const run = new GeminiAcpRunner([process.execPath, FAKE]).start(
      { cwd, prompt: 'hello', settings: { sandbox: { enabled: true } } },
      () => {},
    );
    await expect(run.done).resolves.toMatchObject({
      status: 'failed',
      startFailed: true,
      error: expect.stringContaining('sandbox/settings policy'),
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
