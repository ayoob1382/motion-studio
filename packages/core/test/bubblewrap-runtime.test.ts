import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveBubblewrapCommandInput } from '../src/agent/bubblewrap-runtime.ts';
import type { BubblewrapCommandInput } from '../src/agent/bubblewrap-command.ts';

const roots: string[] = [];
async function fixture(): Promise<BubblewrapCommandInput> {
  const base = await mkdtemp(join(tmpdir(), 'motion-studio-bwrap-'));
  roots.push(base);
  const runtime = join(base, 'runtime');
  const project = join(base, 'project');
  await mkdir(runtime);
  await mkdir(join(project, 'private'), { recursive: true });
  await mkdir(join(project, '.studio'));
  const bwrap = join(runtime, 'bwrap');
  const node = join(runtime, 'node');
  await writeFile(bwrap, '#!/bin/sh\nexit 0\n');
  await writeFile(node, '#!/bin/sh\nexit 0\n');
  await chmod(bwrap, 0o755);
  await chmod(node, 0o755);
  const filesystem = {
    projectRoot: project,
    readRoots: [project],
    writeRoots: [project],
    denyReadFiles: [],
    denyReadDirs: [join(project, 'private')],
    denyWriteFiles: [],
    denyWriteDirs: [join(project, '.studio')],
    denyWriteGlobs: [],
    allowNetwork: false,
  };
  return {
    bwrapPath: bwrap,
    command: [node, 'worker.mjs'],
    cwd: project,
    runtimeReadOnlyPaths: [runtime],
    policy: {
      filesystem,
      network: {
        providerEgress: { mode: 'deny-until-configured', allowedDomains: [] },
        jobEgress: { mode: 'deny', allowedDomains: [] },
      },
    },
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('resolveBubblewrapCommandInput', () => {
  it('canonicalizes and validates every existing executable, runtime and workspace mount before argv construction', async () => {
    const resolved = await resolveBubblewrapCommandInput(await fixture());
    expect(resolved.cwd).toBe(resolved.policy.filesystem.projectRoot);
    expect(resolved.policy.filesystem.readRoots).toEqual([resolved.cwd]);
    expect(resolved.policy.filesystem.writeRoots).toEqual([resolved.cwd]);
    expect(resolved.policy.filesystem.denyReadDirs).toEqual([join(resolved.cwd, 'private')]);
    expect(resolved.policy.filesystem.denyWriteDirs).toEqual([join(resolved.cwd, '.studio')]);
  });

  it('resolves an explicitly authorized symlinked workspace root before building mounts', async () => {
    const input = await fixture();
    const alias = join(roots[roots.length - 1]!, 'project-alias');
    await symlink(input.cwd, alias, 'dir');
    input.cwd = alias;
    input.policy.filesystem.projectRoot = alias;
    input.policy.filesystem.readRoots = [alias];
    input.policy.filesystem.writeRoots = [alias];
    input.policy.filesystem.denyReadDirs = [join(alias, 'private')];
    input.policy.filesystem.denyWriteDirs = [join(alias, '.studio')];

    const resolved = await resolveBubblewrapCommandInput(input);
    expect(resolved.cwd).toBe(input.cwd === alias ? join(roots[roots.length - 1]!, 'project') : input.cwd);
    expect(resolved.policy.filesystem.denyReadDirs).toEqual([join(resolved.cwd, 'private')]);
  });

  it('rejects a project root outside authorized read roots', async () => {
    const input = await fixture();
    const outside = join(roots[roots.length - 1]!, 'outside-project');
    await mkdir(outside);
    input.policy.filesystem.projectRoot = outside;
    await expect(resolveBubblewrapCommandInput(input)).rejects.toThrow(/project root is outside all authorized read roots/);
  });

  it('rejects a workspace-root symlink that resolves into a protected host system tree', async () => {
    const input = await fixture();
    const alias = join(roots[roots.length - 1]!, 'system-alias');
    await symlink('/etc', alias, 'dir');
    input.cwd = alias;
    input.policy.filesystem.projectRoot = alias;
    input.policy.filesystem.readRoots = [alias];
    input.policy.filesystem.writeRoots = [alias];
    await expect(resolveBubblewrapCommandInput(input)).rejects.toThrow(/protected host system directory/);
  });

  it('canonicalizes exact denied files and rejects symlinked file masks', async () => {
    const input = await fixture();
    const secret = join(input.cwd, '.env');
    const locked = join(input.cwd, 'locked.json');
    await writeFile(secret, 'secret');
    await writeFile(locked, '{}');
    input.policy.filesystem.denyReadFiles.push(secret);
    input.policy.filesystem.denyWriteFiles.push(locked);

    const resolved = await resolveBubblewrapCommandInput(input);
    expect(resolved.policy.filesystem.denyReadFiles).toEqual([secret]);
    expect(resolved.policy.filesystem.denyWriteFiles).toEqual([locked]);

    const outsideFile = join(roots[roots.length - 1]!, 'outside-secret');
    await writeFile(outsideFile, 'secret');
    const link = join(input.cwd, 'secret-link');
    await symlink(outsideFile, link, 'file');
    input.policy.filesystem.denyReadFiles.push(link);
    await expect(resolveBubblewrapCommandInput(input)).rejects.toThrow(/regular file, not a link or directory/);
  });

  it('rejects a denied directory symlink that escapes the authorized workspace', async () => {
    const input = await fixture();
    const outside = join(roots[roots.length - 1]!, 'outside');
    await mkdir(outside);
    const link = join(input.cwd, 'private-link');
    await symlink(outside, link, 'dir');
    input.policy.filesystem.denyReadDirs.push(link);
    await expect(resolveBubblewrapCommandInput(input)).rejects.toThrow(/outside every authorized read root/);
  });

  it('rejects missing roots and non-executable host tools instead of guessing mount sources', async () => {
    const input = await fixture();
    input.runtimeReadOnlyPaths.push(join(roots[roots.length - 1]!, 'missing'));
    await expect(resolveBubblewrapCommandInput(input)).rejects.toThrow(/missing or cannot be resolved/);

    const other = await fixture();
    await chmod(other.bwrapPath, 0o644);
    await expect(resolveBubblewrapCommandInput(other)).rejects.toThrow(/not executable/);
  });
});
