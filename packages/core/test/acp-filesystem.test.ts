import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acpPathGlobMatches, authorizeAcpFilesystemPath } from '../src/agent/acp-filesystem.ts';
import type { AgentFilesystemPolicy } from '../src/agent/runner.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'motion-studio-acp-fs-'));
  roots.push(root);
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  await mkdir(project);
  await mkdir(outside);
  await writeFile(join(project, 'ok.txt'), 'allowed');
  await writeFile(join(project, 'secret.txt'), 'secret');
  await writeFile(join(outside, 'outside.txt'), 'outside');
  const policy: AgentFilesystemPolicy = {
    projectRoot: project,
    readRoots: [project],
    writeRoots: [project],
    denyReadFiles: [join(project, 'secret.txt')],
    denyReadDirs: [],
    denyWriteFiles: [join(project, 'locked.txt')],
    denyWriteDirs: [join(project, 'readonly')],
    denyWriteGlobs: [join(project, 'creatives', '*', 'creative.json')],
    allowNetwork: false,
  };
  return { root, project, outside, policy };
}

describe('ACP filesystem authorization', () => {
  it('accepts a regular file inside an allowed read root', async () => {
    const { project, policy } = await fixture();
    await expect(authorizeAcpFilesystemPath(policy, 'read', join(project, 'ok.txt'))).resolves.toBe(await realpath(join(project, 'ok.txt')));
  });

  it('rejects reads outside allowed roots and explicitly denied files', async () => {
    const { project, outside, policy } = await fixture();
    await expect(authorizeAcpFilesystemPath(policy, 'read', join(outside, 'outside.txt'))).rejects.toThrow('outside the job');
    await expect(authorizeAcpFilesystemPath(policy, 'read', join(project, 'secret.txt'))).rejects.toThrow('denied for this file');
  });

  it('rejects symlink reads that resolve outside an allowed root', async () => {
    const { project, outside, policy } = await fixture();
    await symlink(join(outside, 'outside.txt'), join(project, 'escape.txt'));
    await expect(authorizeAcpFilesystemPath(policy, 'read', join(project, 'escape.txt'))).rejects.toThrow('outside the job');
  });

  it('accepts new writes inside an allowed write root', async () => {
    const { project, policy } = await fixture();
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'new.txt'))).resolves.toBe(join(await realpath(project), 'new.txt'));
  });

  it('rejects writes to protected files, directories and glob patterns', async () => {
    const { project, policy } = await fixture();
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'locked.txt'))).rejects.toThrow('denied for this file');
    await mkdir(join(project, 'readonly'));
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'readonly', 'x.txt'))).rejects.toThrow('denied for this directory');
    await mkdir(join(project, 'creatives', 'draft'), { recursive: true });
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'creatives', 'draft', 'creative.json'))).rejects.toThrow('protected path pattern');
  });

  it('rejects writes through symlinked parents and to symlink leaves', async () => {
    const { project, outside, policy } = await fixture();
    await symlink(outside, join(project, 'linked'));
    await symlink(join(outside, 'outside.txt'), join(project, 'leaf-link'));
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'linked', 'new.txt'))).rejects.toThrow('outside the job');
    await expect(authorizeAcpFilesystemPath(policy, 'write', join(project, 'leaf-link'))).rejects.toThrow('symbolic links');
  });

  it('matches escaped literals and recursive glob patterns without treating separators as *', () => {
    expect(acpPathGlobMatches('/work/creatives/*/creative.json', '/work/creatives/one/creative.json')).toBe(true);
    expect(acpPathGlobMatches('/work/creatives/*/creative.json', '/work/creatives/a/b/creative.json')).toBe(false);
    expect(acpPathGlobMatches('/work/**/.claude/settings.json', '/work/a/b/.claude/settings.json')).toBe(true);
    expect(acpPathGlobMatches('/work/creatives/one\\[x\\]/creative.json', '/work/creatives/one[x]/creative.json')).toBe(true);
  });

  it('rejects relative and control-character paths', async () => {
    const { policy } = await fixture();
    await expect(authorizeAcpFilesystemPath(policy, 'read', 'relative.txt')).rejects.toThrow('absolute path');
    await expect(authorizeAcpFilesystemPath(policy, 'read', '/tmp/bad\nname')).rejects.toThrow('control characters');
  });
});
