import { describe, expect, it } from 'vitest';
import { buildBubblewrapCommand } from '../src/agent/bubblewrap-command.ts';
import type { AgentExecutionIsolationPolicy } from '../src/agent/execution-isolation-policy.ts';

const policy = (): AgentExecutionIsolationPolicy => {
  const filesystem = {
    projectRoot: '/work/project',
    readRoots: ['/work', '/linked/lib'],
    writeRoots: ['/work/project'],
    denyReadFiles: [],
    denyReadDirs: ['/work/project/private'],
    denyWriteFiles: [],
    denyWriteDirs: ['/work/project/.studio', '/linked/lib'],
    denyWriteGlobs: [],
    allowNetwork: false,
  };
  return {
    filesystem,
    network: {
      providerEgress: { mode: 'deny-until-configured', allowedDomains: [] },
      jobEgress: { mode: 'deny', allowedDomains: [] },
    },
  };
};

const input = () => ({
  bwrapPath: '/usr/bin/bwrap',
  command: ['/usr/bin/node', '/work/project/worker.mjs', '--label', 'two words'] as [string, ...string[]],
  cwd: '/work/project',
  runtimeReadOnlyPaths: ['/usr', '/lib'],
  policy: policy(),
});

describe('buildBubblewrapCommand', () => {
  it('builds a shell-free, offline namespace command with explicit mounts and a scrubbed environment', () => {
    const result = buildBubblewrapCommand(input());
    expect(result.command).toBe('/usr/bin/bwrap');
    expect(result.args).toEqual(expect.arrayContaining([
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/work', '/work',
      '--bind', '/work/project', '/work/project',
      '--ro-bind', '/work/project/.studio', '/work/project/.studio',
      '--tmpfs', '/work/project/private',
      '--chdir', '/work/project', '--', '/usr/bin/node', '/work/project/worker.mjs', '--label', 'two words',
    ]));
    expect(result.args).not.toContain('sh');
    expect(result.env).toEqual({ HOME: '/home/agent', TMPDIR: '/tmp', PATH: '/usr/bin' });
  });

  it('creates each mountpoint directory once before mounting', () => {
    const result = buildBubblewrapCommand(input());
    const dirs = result.args.flatMap((arg, index) => arg === '--dir' ? [result.args[index + 1]] : []);
    expect(dirs.filter((dir) => dir === '/work')).toHaveLength(1);
    expect(dirs.filter((dir) => dir === '/work/project')).toHaveLength(1);
    expect(dirs.filter((dir) => dir === '/home/agent')).toHaveLength(1);
  });

  it('refuses an offline launch when the filesystem policy grants network capability', () => {
    const p = policy();
    p.filesystem.allowNetwork = true;
    expect(() => buildBubblewrapCommand({ ...input(), policy: p })).toThrow(/requests network access/);
  });

  it('refuses job egress allowlists until an egress proxy exists', () => {
    const p = policy();
    p.network.jobEgress = { mode: 'allowlist', allowedDomains: ['registry.npmjs.org'] };
    expect(() => buildBubblewrapCommand({ ...input(), policy: p })).toThrow(/job network allowlists/);
  });

  it('refuses provider egress if a future policy attempts to enable it without a reviewed adapter', () => {
    const p = policy() as unknown as { filesystem: AgentExecutionIsolationPolicy['filesystem']; network: { providerEgress: { mode: string; allowedDomains: string[] }; jobEgress: AgentExecutionIsolationPolicy['network']['jobEgress'] } };
    p.network.providerEgress = { mode: 'allowlist', allowedDomains: ['generativelanguage.googleapis.com'] };
    expect(() => buildBubblewrapCommand({ ...input(), policy: p as AgentExecutionIsolationPolicy })).toThrow(/provider network access/);
  });

  it('masks exact denied-read and denied-write files while still refusing unsupported globs', () => {
    const fileDenied = policy();
    fileDenied.filesystem.denyReadFiles.push('/work/project/.env');
    fileDenied.filesystem.denyWriteFiles.push('/work/project/locked.json');
    const result = buildBubblewrapCommand({ ...input(), policy: fileDenied });
    expect(result.args).toEqual(expect.arrayContaining([
      '--ro-bind', '/dev/null', '/work/project/.env',
      '--ro-bind', '/work/project/locked.json', '/work/project/locked.json',
    ]));
    const globDenied = policy();
    globDenied.filesystem.denyWriteGlobs.push('/work/project/creatives/*/activity.jsonl');
    expect(() => buildBubblewrapCommand({ ...input(), policy: globDenied })).toThrow(/denyWriteGlobs/);
  });

  it('refuses a cwd outside read roots and write roots outside read roots', () => {
    expect(() => buildBubblewrapCommand({ ...input(), cwd: '/outside' })).toThrow(/working directory/);
    const p = policy();
    p.filesystem.writeRoots = ['/outside'];
    expect(() => buildBubblewrapCommand({ ...input(), policy: p })).toThrow(/write roots/);
  });

  it('refuses broad root mounts and non-canonical paths', () => {
    const p = policy();
    p.filesystem.readRoots = ['/'];
    expect(() => buildBubblewrapCommand({ ...input(), policy: p })).toThrow(/host root/);
    expect(() => buildBubblewrapCommand({ ...input(), cwd: '/work/../outside' })).toThrow(/non-canonical/);
  });

  it('does not re-expose a write-denied directory that is outside every read root', () => {
    const p = policy();
    p.filesystem.denyWriteDirs.push('/host/private');
    const result = buildBubblewrapCommand({ ...input(), policy: p });
    expect(result.args).not.toContain('/host/private');
  });

  it('refuses runtime mounts that could expose host user data or broad system configuration', () => {
    for (const runtimeReadOnlyPaths of [['/home/user'], ['/var'], ['/etc'], ['/root']]) {
      expect(() => buildBubblewrapCommand({ ...input(), runtimeReadOnlyPaths })).toThrow(/narrow runtime mounts/);
    }
    expect(() => buildBubblewrapCommand({ ...input(), runtimeReadOnlyPaths: ['/usr', '/etc/ssl/certs'] })).not.toThrow();
  });

  it('requires the child executable to be inside an explicit runtime mount', () => {
    expect(() => buildBubblewrapCommand({ ...input(), command: ['/bin/bash'] })).toThrow(/outside the read-only runtime mounts/);
  });
});
