import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pinBubblewrapMountSources } from '../src/agent/bubblewrap-fd.ts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('pinBubblewrapMountSources', () => {
  it('replaces bind sources with inherited descriptors and preserves destinations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motion-studio-fd-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    const privateDir = join(workspace, 'private');
    await mkdir(privateDir, { recursive: true });

    const pinned = await pinBubblewrapMountSources([
      '--ro-bind', workspace, workspace,
      '--bind', privateDir, privateDir,
      '--chdir', workspace,
    ]);
    try {
      expect(pinned.args).toEqual([
        '--ro-bind', '/proc/self/fd/3', workspace,
        '--bind', '/proc/self/fd/4', privateDir,
        '--chdir', workspace,
      ]);
      expect(pinned.stdio).toHaveLength(2);
      expect(await realpath(`/proc/self/fd/${Number(pinned.stdio[0])}`)).toBe(workspace);
      expect(await realpath(`/proc/self/fd/${Number(pinned.stdio[1])}`)).toBe(privateDir);
    } finally {
      await pinned.close();
    }
  });

  it('pins regular-file and null-device mask sources as inherited descriptors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motion-studio-fd-files-'));
    roots.push(root);
    const protectedFile = join(root, 'locked.json');
    await writeFile(protectedFile, '{}');

    const pinned = await pinBubblewrapMountSources([
      '--ro-bind', protectedFile, protectedFile,
      '--ro-bind', '/dev/null', join(root, '.env'),
    ]);
    try {
      expect(pinned.args).toEqual([
        '--ro-bind', '/proc/self/fd/3', protectedFile,
        '--ro-bind', '/proc/self/fd/4', join(root, '.env'),
      ]);
      expect(pinned.stdio).toHaveLength(2);
      expect(await realpath(`/proc/self/fd/${Number(pinned.stdio[0])}`)).toBe(protectedFile);
      expect(await realpath(`/proc/self/fd/${Number(pinned.stdio[1])}`)).toBe('/dev/null');
    } finally {
      await pinned.close();
    }
  });

  it('resolves an authorized symlink to its canonical directory before pinning', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motion-studio-fd-link-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    const alias = join(root, 'workspace-alias');
    await mkdir(workspace);
    await symlink(workspace, alias, 'dir');

    const pinned = await pinBubblewrapMountSources(['--ro-bind', alias, alias]);
    try {
      expect(pinned.args).toEqual(['--ro-bind', '/proc/self/fd/3', alias]);
      expect(await realpath(`/proc/self/fd/${Number(pinned.stdio[0])}`)).toBe(workspace);
    } finally {
      await pinned.close();
    }
  });

  it('rejects malformed or non-canonical mount sources', async () => {
    await expect(pinBubblewrapMountSources(['--bind', 'relative', '/target']))
      .rejects.toThrow(/canonical absolute path/);
    await expect(pinBubblewrapMountSources(['--ro-bind', '/tmp/../etc', '/target']))
      .rejects.toThrow(/canonical absolute path/);
  });
});
