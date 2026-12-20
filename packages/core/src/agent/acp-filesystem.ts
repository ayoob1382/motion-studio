import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentFilesystemPolicy } from './runner.ts';

export type AcpFilesystemOperation = 'read' | 'write';

function slash(path: string): string {
  const normalized = path.split(String.fromCharCode(92)).join('/').replace(/\/+$/, '');
  return normalized.replace(/^([A-Za-z]):(?=\/|$)/, (_match, drive: string) => '/' + drive.toLowerCase()) || '/';
}

/** Match escaped absolute-path globs emitted by codebases.ts (backslash escapes literals, * and ** are wildcards). */
export function acpPathGlobMatches(pattern: string, candidate: string): boolean {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\' && i + 1 < pattern.length) {
      source += charEscape(pattern[++i]!);
    } else if (char === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += charEscape(char);
    }
  }
  source += '$';
  try { return new RegExp(source).test(slash(candidate)); } catch { return false; }
}

function charEscape(value: string): string {
  return value.replace(/[.*+?^()|{}$[\]\\]/g, '\\$&');
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

async function canonicalExisting(path: string): Promise<string> {
  return realpath(resolve(path));
}

/** Resolve a not-yet-existing write target through its nearest existing parent. */
async function canonicalForWrite(path: string): Promise<{ path: string; exists: boolean; isSymlink: boolean; isFile: boolean }> {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute));
  const target = join(parent, basename(absolute));
  try {
    const info = await lstat(target);
    return { path: target, exists: true, isSymlink: info.isSymbolicLink(), isFile: info.isFile() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { path: target, exists: false, isSymlink: false, isFile: false };
  }
}

async function canonicalDenyPath(path: string): Promise<string> {
  try { return await canonicalExisting(path); }
  catch {
    const parent = await realpath(dirname(resolve(path))).catch(() => dirname(resolve(path)));
    return join(parent, basename(resolve(path)));
  }
}

async function canonicalRoots(paths: string[]): Promise<string[]> {
  const roots: string[] = [];
  for (const path of paths) {
    if (!isAbsolute(path) || /[\0-\x1f\x7f]/.test(path)) throw new Error('Invalid filesystem policy root');
    roots.push(await canonicalExisting(path));
  }
  return [...new Set(roots)];
}

/**
 * Authorize one ACP fs/read_text_file or fs/write_text_file request.
 * This only returns a checked canonical path; it does not perform I/O. Callers must
 * keep the actual operation inside the same host-controlled critical section.
 */
export async function authorizeAcpFilesystemPath(
  policy: AgentFilesystemPolicy,
  operation: AcpFilesystemOperation,
  requestedPath: string,
): Promise<string> {
  if (typeof requestedPath !== 'string' || !requestedPath || !isAbsolute(requestedPath) || /[\0-\x1f\x7f]/.test(requestedPath)) {
    throw new Error('ACP filesystem path must be an absolute path without control characters');
  }
  if (!policy.projectRoot || !isAbsolute(policy.projectRoot)) throw new Error('Invalid filesystem policy project root');

  let candidate: string;
  if (operation === 'read') {
    candidate = await canonicalExisting(requestedPath);
    const info = await stat(candidate);
    if (!info.isFile()) throw new Error('ACP filesystem reads are limited to regular files');
  } else {
    const result = await canonicalForWrite(requestedPath);
    if (result.isSymlink) throw new Error('ACP filesystem writes cannot target symbolic links');
    if (result.exists && !result.isFile) throw new Error('ACP filesystem writes are limited to regular files');
    candidate = result.path;
  }

  const allowedRoots = await canonicalRoots(operation === 'read' ? policy.readRoots : policy.writeRoots);
  if (!allowedRoots.some((root) => within(root, candidate))) {
    throw new Error('ACP filesystem ' + operation + ' is outside the job allowed roots');
  }

  const denyFiles = operation === 'read' ? policy.denyReadFiles : policy.denyWriteFiles;
  const denyDirs = operation === 'read' ? policy.denyReadDirs : policy.denyWriteDirs;
  const [files, dirs] = await Promise.all([
    Promise.all(denyFiles.map(canonicalDenyPath)),
    Promise.all(denyDirs.map(canonicalDenyPath)),
  ]);
  if (files.some((path) => path === candidate)) throw new Error('ACP filesystem ' + operation + ' is denied for this file');
  if (dirs.some((path) => within(path, candidate))) throw new Error('ACP filesystem ' + operation + ' is denied for this directory');
  if (operation === 'write') {
    // Resolve the project-root prefix in policy globs too. macOS commonly exposes
    // /var through /private/var, so realpath(candidate) and the original glob
    // otherwise refer to the same location using different absolute prefixes.
    const projectRoot = await canonicalExisting(policy.projectRoot);
    const protectedPath = (pattern: string): string => {
      if (pattern === policy.projectRoot) return projectRoot;
      const prefix = policy.projectRoot.endsWith(sep) ? policy.projectRoot : policy.projectRoot + sep;
      return pattern.startsWith(prefix) ? projectRoot + pattern.slice(policy.projectRoot.length) : pattern;
    };
    if (policy.denyWriteGlobs.some((pattern) => acpPathGlobMatches(protectedPath(pattern), candidate))) {
      throw new Error('ACP filesystem write matches a protected path pattern');
    }
  }
  return candidate;
}
