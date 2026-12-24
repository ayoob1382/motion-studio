import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpFilesystemProxy } from '../src/agent/acp-filesystem.ts';
import type { AgentFilesystemPolicy } from '../src/agent/runner.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'motion-studio-acp-proxy-'));
  roots.push(base);
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  await mkdir(project);
  await mkdir(outside);
  await writeFile(join(project, 'notes.txt'), 'first\nsecond\nthird\n');
  await writeFile(join(project, 'secret.txt'), 'do not read');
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
  return { base, project, outside, policy, proxy: new AcpFilesystemProxy(policy, 'session-1') };
}

describe('AcpFilesystemProxy', () => {
  it('reads only authorized files and supports ACP line/limit selection', async () => {
    const { project, proxy } = await fixture();
    await expect(proxy.read({ sessionId: 'session-1', path: join(project, 'notes.txt'), line: 2, limit: 1 }))
      .resolves.toEqual({ content: 'second\n' });
  });

  it('rejects a different session, outside roots, and explicitly denied reads', async () => {
    const { project, outside, proxy } = await fixture();
    await expect(proxy.read({ sessionId: 'other', path: join(project, 'notes.txt') })).rejects.toThrow('different session');
    await expect(proxy.read({ sessionId: 'session-1', path: join(outside, 'outside.txt') })).rejects.toThrow('outside the authorized policy');
    await expect(proxy.read({ sessionId: 'session-1', path: join(project, 'secret.txt') })).rejects.toThrow('outside the authorized policy');
  });

  it('honors an explicitly authorized symlinked project-root spelling', async () => {
    const { base, project, policy } = await fixture();
    const alias = join(base, 'project-alias');
    await symlink(project, alias);
    const proxy = new AcpFilesystemProxy({
      ...policy,
      readRoots: [alias],
      writeRoots: [alias],
    }, 'session-1');

    await expect(proxy.read({ sessionId: 'session-1', path: join(alias, 'notes.txt') }))
      .resolves.toEqual({ content: 'first\\nsecond\\nthird\\n' });
    await expect(proxy.write({ sessionId: 'session-1', path: join(alias, 'created-through-alias.txt'), content: 'safe write' }))
      .resolves.toEqual({});
    await expect(readFile(join(project, 'created-through-alias.txt'), 'utf8')).resolves.toBe('safe write');

    const nested = join(alias, 'nested-link');
    await symlink(base, nested);
    await expect(proxy.read({ sessionId: 'session-1', path: join(nested, 'outside', 'outside.txt') })).rejects.toThrow();
    await expect(proxy.write({ sessionId: 'session-1', path: join(nested, 'new.txt'), content: 'blocked' })).rejects.toThrow();
  });

  it('refuses symlink reads and hard-linked files', async () => {
    const { project, outside, proxy } = await fixture();
    await symlink(join(outside, 'outside.txt'), join(project, 'escape.txt'));
    await link(join(project, 'notes.txt'), join(project, 'hardlink.txt'));
    await expect(proxy.read({ sessionId: 'session-1', path: join(project, 'escape.txt') })).rejects.toThrow();
    await expect(proxy.read({ sessionId: 'session-1', path: join(project, 'hardlink.txt') })).rejects.toThrow();
  });

  it('writes atomically inside the authorized root', async () => {
    const { project, proxy } = await fixture();
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'new.txt'), content: 'created safely' })).resolves.toEqual({});
    await expect(readFile(join(project, 'new.txt'), 'utf8')).resolves.toBe('created safely');
  });

  it('denies protected files, directories, and protected globs', async () => {
    const { project, proxy } = await fixture();
    await mkdir(join(project, 'readonly'));
    await mkdir(join(project, 'creatives', 'draft'), { recursive: true });
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'locked.txt'), content: 'x' })).rejects.toThrow('authorized policy');
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'readonly', 'x.txt'), content: 'x' })).rejects.toThrow('authorized policy');
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'creatives', 'draft', 'creative.json'), content: 'x' })).rejects.toThrow('authorized policy');
  });

  it('refuses symlinked parents, symlink leaves, and hard-linked targets', async () => {
    const { project, outside, proxy } = await fixture();
    await symlink(outside, join(project, 'linked'));
    await symlink(join(outside, 'outside.txt'), join(project, 'leaf-link'));
    await link(join(project, 'notes.txt'), join(project, 'hardlink-target.txt'));
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'linked', 'new.txt'), content: 'x' })).rejects.toThrow();
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'leaf-link'), content: 'x' })).rejects.toThrow();
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'hardlink-target.txt'), content: 'x' })).rejects.toThrow();
  });

  it('rejects oversized content and non-normalized paths', async () => {
    const { project, proxy } = await fixture();
    await expect(proxy.write({ sessionId: 'session-1', path: join(project, 'large.txt'), content: 'x'.repeat(1024 * 1024 + 1) })).rejects.toThrow('1 MiB');
    await expect(proxy.read({ sessionId: 'session-1', path: `${project}/folder/../notes.txt` })).rejects.toThrow('normalized');
  });
});
