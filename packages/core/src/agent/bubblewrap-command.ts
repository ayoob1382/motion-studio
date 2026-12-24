import { posix } from 'node:path';
import type { AgentExecutionIsolationPolicy } from './execution-isolation-policy.ts';

export interface BubblewrapCommandInput {
  /** Absolute path to the bubblewrap executable on the host. */
  bwrapPath: string;
  /** Absolute executable path and argv; no shell string is accepted. */
  command: [string, ...string[]];
  cwd: string;
  /** Canonical, existing host runtime directories needed by the executable (for example /usr and /lib). */
  runtimeReadOnlyPaths: string[];
  policy: AgentExecutionIsolationPolicy;
}

export interface BubblewrapCommand {
  command: string;
  args: string[];
  /** Deliberately minimal environment; provider credentials and host environment are not inherited. */
  env: { HOME: string; TMPDIR: string; PATH: string };
}

function canonicalAbsolute(value: string, label: string): string {
  if (!value || value.includes('\0') || !posix.isAbsolute(value) || posix.normalize(value) !== value || (value.length > 1 && value.endsWith('/'))) {
    throw new Error(`Bubblewrap refuses non-canonical absolute ${label}`);
  }
  return value;
}

function isInside(root: string, target: string): boolean {
  const rel = posix.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel));
}

function uniqueSorted(paths: string[]): string[] {
  return [...new Set(paths)].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function destinationDirs(targets: string[]): string[] {
  const dirs = new Set<string>();
  for (const target of targets) {
    const parts = target.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += '/' + part;
      dirs.add(current);
    }
  }
  return [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

/**
 * Build a shell-free, fully offline Bubblewrap invocation.
 *
 * This deliberately supports less than the full policy model: network proxy
 * access, file-level masks and deny globs are rejected until their enforcement
 * adapters exist. Callers must resolve every host path with realpath, verify
 * ownership/existence, and prepare any required mount sources before invoking
 * this pure argv builder. It must never be used as an unsandboxed fallback.
 */
export function buildBubblewrapCommand(input: BubblewrapCommandInput): BubblewrapCommand {
  const bwrapPath = canonicalAbsolute(input.bwrapPath, 'executable path');
  if (!input.command.length || input.command.some((part) => typeof part !== 'string' || part.includes('\0'))) {
    throw new Error('Bubblewrap requires a non-empty executable argv without NUL bytes');
  }
  const executable = canonicalAbsolute(input.command[0], 'child executable');
  const cwd = canonicalAbsolute(input.cwd, 'working directory');
  const runtime = uniqueSorted(input.runtimeReadOnlyPaths.map((p) => canonicalAbsolute(p, 'runtime mount')));
  if (!runtime.length || runtime.some((p) => p === '/' || p === '/etc' || ['/home', '/root', '/tmp', '/proc', '/sys', '/dev', '/run', '/var', '/mnt', '/media'].some((reserved) => isInside(reserved, p)))) {
    throw new Error('Bubblewrap requires explicit, narrow runtime mounts; broad or reserved mounts are refused');
  }
  if (!runtime.some((root) => isInside(root, executable))) {
    throw new Error('Bubblewrap child executable is outside the read-only runtime mounts');
  }

  const { filesystem, network } = input.policy;
  if (network.providerEgress.mode !== 'deny-until-configured' || network.providerEgress.allowedDomains.length !== 0) {
    throw new Error('Bubblewrap offline builder refuses unreviewed provider network access');
  }
  if (filesystem.allowNetwork) {
    throw new Error('Bubblewrap offline builder refuses a job policy that requests network access');
  }
  if (network.jobEgress.mode !== 'deny' || network.jobEgress.allowedDomains.length !== 0) {
    throw new Error('Bubblewrap offline builder refuses job network allowlists until a restricted egress proxy exists');
  }
  if (filesystem.denyWriteGlobs.length) {
    throw new Error('Bubblewrap cannot enforce denyWriteGlobs yet; refusing the policy');
  }

  const readRoots = uniqueSorted(filesystem.readRoots.map((p) => canonicalAbsolute(p, 'read root')));
  const writeRoots = uniqueSorted(filesystem.writeRoots.map((p) => canonicalAbsolute(p, 'write root')));
  const denyReadFiles = uniqueSorted(filesystem.denyReadFiles.map((p) => canonicalAbsolute(p, 'read-deny file')));
  const denyWriteFiles = uniqueSorted(filesystem.denyWriteFiles.map((p) => canonicalAbsolute(p, 'write-deny file')));
  const denyReadDirs = uniqueSorted(filesystem.denyReadDirs.map((p) => canonicalAbsolute(p, 'read-deny directory')));
  const denyWriteDirs = uniqueSorted(filesystem.denyWriteDirs.map((p) => canonicalAbsolute(p, 'write-deny directory')));
  if ([...readRoots, ...writeRoots, ...denyReadDirs, ...denyWriteDirs].some((p) => p === '/')) {
    throw new Error('Bubblewrap refuses a filesystem policy that grants or masks the host root');
  }
  if (!readRoots.some((root) => isInside(root, cwd))) {
    throw new Error('Bubblewrap working directory is outside all authorized read roots');
  }
  if (writeRoots.some((root) => !readRoots.some((readRoot) => isInside(readRoot, root)))) {
    throw new Error('Bubblewrap write roots must be contained by an authorized read root');
  }

  const args = [
    '--new-session', '--die-with-parent',
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--tmpfs', '/',
  ];

  // Recreate only the directories needed for the explicit runtime and workspace mounts.
  args.push('--dir', '/home', '--tmpfs', '/home', '--dir', '/tmp', '--tmpfs', '/tmp');
  args.push('--dir', '/proc', '--proc', '/proc', '--dir', '/dev', '--dev', '/dev');
  const requiredDirs = destinationDirs([
    ...runtime, ...readRoots, ...writeRoots,
    ...denyReadFiles.filter((denied) => readRoots.some((root) => isInside(root, denied))).map((path) => posix.dirname(path)),
    ...denyWriteFiles.filter((denied) => readRoots.some((root) => isInside(root, denied))).map((path) => posix.dirname(path)),
    ...denyReadDirs.filter((denied) => readRoots.some((root) => isInside(root, denied))),
    ...denyWriteDirs.filter((denied) => readRoots.some((root) => isInside(root, denied))),
    '/home/agent',
  ]).filter((dir) => !['/home', '/tmp', '/proc', '/dev'].includes(dir));
  for (const dir of requiredDirs) args.push('--dir', dir);

  for (const path of runtime) args.push('--ro-bind', path, path);
  for (const path of readRoots) args.push('--ro-bind', path, path);
  for (const path of writeRoots) args.push('--bind', path, path);
  // Exact write-deny files are rebound read-only after writable roots are mounted.
  // Exact read-deny files are replaced with the host null device, read-only, so their contents are unavailable.
  // Directory masks are applied last and therefore dominate any nested file masks.
  const visibleWriteFiles = denyWriteFiles.filter((path) =>
    readRoots.some((root) => isInside(root, path)) &&
    !denyWriteDirs.some((denied) => isInside(denied, path)));
  const visibleReadFiles = denyReadFiles.filter((path) =>
    readRoots.some((root) => isInside(root, path)) &&
    !denyReadDirs.some((denied) => isInside(denied, path)));
  for (const path of visibleWriteFiles) args.push('--ro-bind', path, path);
  for (const path of visibleReadFiles) args.push('--ro-bind', '/dev/null', path);
  // A read-deny directory is hidden; a write-deny directory remains readable but is mounted read-only.
  for (const path of denyWriteDirs.filter((denied) => readRoots.some((root) => isInside(root, denied)))) args.push('--ro-bind', path, path);
  for (const path of denyReadDirs.filter((denied) => readRoots.some((root) => isInside(root, denied)))) args.push('--tmpfs', path);

  args.push('--clearenv', '--setenv', 'HOME', '/home/agent', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'PATH', '/usr/bin');
  args.push('--chdir', cwd, '--', executable, ...input.command.slice(1));

  return {
    command: bwrapPath,
    args,
    env: { HOME: '/home/agent', TMPDIR: '/tmp', PATH: '/usr/bin' },
  };
}
