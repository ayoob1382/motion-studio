import { constants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { access, realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import type { BubblewrapCommandInput } from './bubblewrap-command.ts';

/**
 * Resolve and validate host paths before the pure argv builder is called.
 *
 * The builder intentionally does no filesystem I/O. This adapter turns launcher
 * paths into canonical host paths and refuses missing, wrong-kind, or
 * non-executable inputs. It does not spawn Bubblewrap and is not, by itself, a
 * sandbox boundary.
 */
export async function resolveBubblewrapCommandInput(input: BubblewrapCommandInput): Promise<BubblewrapCommandInput> {
  const lexical = (value: string, label: string): string => {
    if (!value || value.includes('\0') || !posix.isAbsolute(value) || posix.normalize(value) !== value || (value.length > 1 && value.endsWith('/'))) {
      throw new Error(`Bubblewrap refuses non-canonical absolute ${label}`);
    }
    return value;
  };

  const existing = async (value: string, label: string, kind: 'file' | 'directory', executable = false): Promise<string> => {
    const path = lexical(value, label);
    let resolved: string;
    try { resolved = await realpath(path); }
    catch { throw new Error(`Bubblewrap ${label} is missing or cannot be resolved`); }
    const info = await stat(resolved).catch(() => null);
    if (!info) throw new Error(`Bubblewrap ${label} is unavailable`);
    if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) {
      throw new Error(`Bubblewrap ${label} must be a regular ${kind}`);
    }
    if (kind === 'file' && info.nlink > 1) throw new Error(`Bubblewrap refuses a hard-linked ${label}`);
    if (executable) {
      try { await access(resolved, constants.X_OK); }
      catch { throw new Error(`Bubblewrap ${label} is not executable`); }
    }
    return resolved;
  };

  const bwrapPath = await existing(input.bwrapPath, 'host executable', 'file', true);
  const executable = await existing(input.command[0] ?? '', 'child executable', 'file', true);
  const cwd = await existing(input.cwd, 'working directory', 'directory');
  const runtimeReadOnlyPaths = await Promise.all(input.runtimeReadOnlyPaths.map(async (path) => {
    const resolved = await existing(path, 'runtime mount', 'directory');
    // Ubuntu's /lib, /lib64, /bin and /sbin are commonly symlinks into /usr.
    // Preserve these well-known mount aliases so ELF interpreters retain their
    // expected paths inside the namespace, but only when they resolve into /usr.
    if (resolved !== path) {
      const systemAlias = ['/lib', '/lib64', '/bin', '/sbin'].includes(path);
      if (!systemAlias || !(resolved === '/usr' || resolved.startsWith('/usr/'))) {
        throw new Error('Bubblewrap refuses an unexpected symlinked runtime mount');
      }
      return path;
    }
    return resolved;
  }));
  const filesystem = input.policy.filesystem;
  const readRoots = await Promise.all(filesystem.readRoots.map((path) => existing(path, 'read root', 'directory')));
  const writeRoots = await Promise.all(filesystem.writeRoots.map((path) => existing(path, 'write root', 'directory')));

  const inside = (root: string, target: string): boolean => {
    const relative = posix.relative(root, target);
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative));
  };
  // A selected workspace may be a symlink. After realpath, never let that
  // symlink turn a project/codebase grant into access to host system trees.
  const protectedSystemTrees = ['/etc', '/root', '/proc', '/sys', '/dev', '/run', '/var', '/mnt', '/media', '/usr', '/lib', '/bin', '/sbin', '/opt'];
  const unsafeRoot = (path: string) => path === '/' || path === '/home' || path === '/tmp'
    || protectedSystemTrees.some((root) => inside(root, path));
  if ([...readRoots, ...writeRoots].some(unsafeRoot)) {
    throw new Error('Bubblewrap refuses a workspace root that resolves into a protected host system directory');
  }

  const resolveDeniedDirectory = async (path: string, label: string): Promise<string> => {
    lexical(path, label);
    // Denials outside every readable root need no mount: the namespace cannot see them.
    if (![...readRoots, ...filesystem.readRoots].some((root) => inside(root, path))) return path;
    const resolved = await existing(path, label, 'directory');
    if (!readRoots.some((root) => inside(root, resolved))) {
      throw new Error(`Bubblewrap ${label} resolves outside every authorized read root`);
    }
    return resolved;
  };

  const denyReadDirs = await Promise.all(filesystem.denyReadDirs.map((path) => resolveDeniedDirectory(path, 'read-deny directory')));
  const denyWriteDirs = await Promise.all(filesystem.denyWriteDirs.map((path) => resolveDeniedDirectory(path, 'write-deny directory')));

  const resolveDeniedFile = async (path: string, label: string, coveredDirectories: string[]): Promise<string> => {
    lexical(path, label);
    // A directory already hidden by a directory rule needs no second file mask.
    if (coveredDirectories.includes(path)) return path;
    // Denials outside every readable root are already unreachable in the namespace.
    if (![...readRoots, ...filesystem.readRoots].some((root) => inside(root, path))) return path;
    let info;
    try { info = await lstat(path); }
    catch { throw new Error(`Bubblewrap ${label} is missing or cannot be inspected`); }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Bubblewrap ${label} must be an existing regular file, not a link or directory`);
    }
    if (info.nlink > 1) throw new Error(`Bubblewrap refuses a hard-linked ${label}`);
    let resolved: string;
    try { resolved = await realpath(path); }
    catch { throw new Error(`Bubblewrap ${label} is missing or cannot be resolved`); }
    if (!readRoots.some((root) => inside(root, resolved))) {
      throw new Error(`Bubblewrap ${label} resolves outside every authorized read root`);
    }
    return resolved;
  };
  const denyReadFiles = await Promise.all(filesystem.denyReadFiles.map((path) =>
    resolveDeniedFile(path, 'read-deny file', [...filesystem.denyReadDirs, ...denyReadDirs])));
  const denyWriteFiles = await Promise.all(filesystem.denyWriteFiles.map((path) =>
    resolveDeniedFile(path, 'write-deny file', denyWriteDirs)));
  const projectRoot = await existing(filesystem.projectRoot, 'project root', 'directory');
  if (unsafeRoot(projectRoot)) {
    throw new Error('Bubblewrap refuses a project root that resolves into a protected host system directory');
  }
  if (!readRoots.some((root) => inside(root, projectRoot))) {
    throw new Error('Bubblewrap project root is outside all authorized read roots');
  }

  return {
    ...input,
    bwrapPath,
    command: [executable, ...input.command.slice(1)],
    cwd,
    runtimeReadOnlyPaths,
    policy: {
      ...input.policy,
      filesystem: {
        ...filesystem,
        projectRoot,
        readRoots,
        writeRoots,
        denyReadDirs,
        denyWriteDirs,
        denyReadFiles,
        denyWriteFiles,
      },
    },
  };
}
