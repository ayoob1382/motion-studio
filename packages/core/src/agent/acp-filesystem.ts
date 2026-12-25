import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { withConfinedFile, MAX_AGENT_FILE_BYTES } from '../brand/agent-guard.ts';
import type { AgentFilesystemPolicy } from './runner.ts';

export type AcpFilesystemOperation = 'read' | 'write';

function slash(path: string): string {
  const normalized = path.split(String.fromCharCode(92)).join('/');
  let end = normalized.length;
  while (end > 1 && normalized[end - 1] === '/') end--;
  const trimmed = normalized.slice(0, end);
  if (trimmed.length >= 2 && trimmed[1] === ':') return '/' + trimmed[0]!.toLowerCase() + trimmed.slice(2);
  return trimmed || '/';
}
function charEscape(value: string): string {
  const special = '.+^$(){}|[]';
  return special.includes(value) || value === String.fromCharCode(92)
    ? String.fromCharCode(92) + value
    : value;
}

/** Match escaped absolute-path globs emitted by codebases.ts (backslash escapes literals, * and ** are wildcards). */
export function acpPathGlobMatches(pattern: string, candidate: string): boolean {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\' && i + 1 < pattern.length) source += charEscape(pattern[++i]!);
    else if (char === '*') {
      if (pattern[i + 1] === '*') { i++; if (pattern[i + 1] === '/') { i++; source += '(?:.*/)?'; } else source += '.*'; }
      else source += '[^/]*';
    } else source += charEscape(char);
  }
  try { return new RegExp(source + '$').test(slash(candidate)); } catch { return false; }
}
function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
function validatePath(path: unknown): string {
  if (typeof path !== 'string' || !path || !isAbsolute(path) ||
      Array.from(path).some((char) => { const code = char.charCodeAt(0); return code < 32 || code === 127; })) {
    throw new Error('ACP filesystem path must be absolute and contain no control characters');
  }
  const normalized = resolve(path);
  if (normalized !== path) throw new Error('ACP filesystem path must be normalized');
  return normalized;
}
type CanonicalRoot = { lexical: string; real: string };
async function canonicalRoots(paths: string[]): Promise<CanonicalRoot[]> {
  const out: CanonicalRoot[] = [];
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error('Invalid filesystem policy root');
    const lexical = resolve(path);
    const real = await realpath(lexical).catch(() => null);
    if (!real) throw new Error('An authorized filesystem root is unavailable');
    if (!out.some((root) => root.lexical === lexical && root.real === real)) out.push({ lexical, real });
  }
  // Prefer the narrowest explicitly authorized alias when roots overlap.
  return out.sort((a, b) => b.lexical.length - a.lexical.length);
}
function mapAuthorizedPath(path: string, roots: CanonicalRoot[]): { root: string; path: string } | null {
  for (const candidate of roots) {
    if (!within(candidate.lexical, path)) continue;
    const rel = relative(candidate.lexical, path);
    const mapped = rel ? resolve(candidate.real, rel) : candidate.real;
    if (within(candidate.real, mapped)) return { root: candidate.real, path: mapped };
  }
  return null;
}
async function denied(path: string, files: string[], dirs: string[]): Promise<boolean> {
  const [realFiles, realDirs] = await Promise.all([
    Promise.all(files.map(async (p) => realpath(p).catch(() => resolve(p)))),
    Promise.all(dirs.map(async (p) => realpath(p).catch(() => resolve(p)))),
  ]);
  return realFiles.includes(path) || realDirs.some((dir) => within(dir, path));
}

/** Host-side ACP filesystem bridge. Every operation rechecks the launcher-generated policy. */
export class AcpFilesystemProxy {
  constructor(private readonly policy: AgentFilesystemPolicy, private readonly sessionId: string) {}

  private checkSession(value: unknown): void {
    if (value !== this.sessionId) throw new Error('ACP filesystem request belongs to a different session');
  }

  async read(params: { sessionId?: unknown; path?: unknown; line?: unknown; limit?: unknown }): Promise<{ content: string }> {
    this.checkSession(params.sessionId);
    const requested = validatePath(params.path);
    const roots = await canonicalRoots(this.policy.readRoots);
    const mapped = mapAuthorizedPath(requested, roots);
    if (!mapped || await denied(mapped.path, this.policy.denyReadFiles, this.policy.denyReadDirs)) {
      throw new Error('ACP filesystem read is outside the authorized policy');
    }
    const root = mapped.root;
    const rel = relative(root, mapped.path);
    if (!rel || rel === '..' || rel.startsWith('..' + sep)) throw new Error('ACP filesystem read is outside the authorized root');
    const result = await withConfinedFile(root, rel, true, async (handle, info) => {
      if (info.size > MAX_AGENT_FILE_BYTES) throw new Error('ACP filesystem file exceeds the 1 MiB limit');
      const buffer = Buffer.alloc(MAX_AGENT_FILE_BYTES + 1);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > MAX_AGENT_FILE_BYTES) throw new Error('ACP filesystem file exceeds the 1 MiB limit');
      }
      return buffer.subarray(0, total).toString('utf8');
    });
    if (typeof result !== 'string') throw new Error('ACP filesystem file is missing or cannot be read safely');
    const line = params.line ?? 1;
    const limit = params.limit ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(line) || (line as number) < 1 || !Number.isSafeInteger(limit) || (limit as number) < 0) {
      throw new Error('Invalid ACP read line/limit');
    }
    const lines = result.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    return { content: lines.slice((line as number) - 1, (line as number) - 1 + (limit as number)).join('') };
  }

  async write(params: { sessionId?: unknown; path?: unknown; content?: unknown }): Promise<Record<string, never>> {
    this.checkSession(params.sessionId);
    const requestedInput = validatePath(params.path);
    if (typeof params.content !== 'string') throw new Error('ACP filesystem write content must be text');
    if (Buffer.byteLength(params.content, 'utf8') > MAX_AGENT_FILE_BYTES) throw new Error('ACP filesystem write exceeds the 1 MiB limit');

    const roots = await canonicalRoots(this.policy.writeRoots);
    const mapped = mapAuthorizedPath(requestedInput, roots);
    if (!mapped) throw new Error('ACP filesystem write is outside the authorized policy');
    // Work on the canonical target after mapping an explicitly authorized project-root alias.
    // Symlinks below that root are still refused by the parent and target checks.
    const requested = mapped.path;
    const parent = dirname(requested);
    const realParent = await realpath(parent).catch(() => null);
    if (!realParent || realParent !== parent) throw new Error('ACP filesystem writes cannot use symlinked or missing parent directories');

    const root = mapped.root;
    const realProjectRoot = await realpath(this.policy.projectRoot).catch(() => null);
    const originalProjectRoot = resolve(this.policy.projectRoot);
    const normalizedGlobs = this.policy.denyWriteGlobs.map((pattern) => {
      if (!realProjectRoot) return pattern;
      const prefix = originalProjectRoot.endsWith(sep) ? originalProjectRoot : originalProjectRoot + sep;
      return pattern === originalProjectRoot ? realProjectRoot
        : pattern.startsWith(prefix) ? realProjectRoot + pattern.slice(originalProjectRoot.length)
        : pattern;
    });
    if (!root || requested === root || await denied(requested, this.policy.denyWriteFiles, this.policy.denyWriteDirs) ||
        normalizedGlobs.some((pattern) => acpPathGlobMatches(pattern, requested))) {
      throw new Error('ACP filesystem write is outside the authorized policy');
    }

    const before = await lstat(requested).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink > 1)) {
      throw new Error('ACP filesystem writes refuse symlink, hard-linked, or non-regular targets');
    }

    const temp = join(parent, `.${basename(requested)}.acp-${randomBytes(8).toString('hex')}.tmp`);
    let created = false;
    try {
      const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, before ? before.mode & 0o777 : 0o600);
      created = true;
      try { await handle.writeFile(params.content, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }

      const [parentAfter, targetAfter] = await Promise.all([
        realpath(parent).catch(() => null),
        lstat(requested).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error)),
      ]);
      const unchanged = before
        ? !!targetAfter && targetAfter.isFile() && !targetAfter.isSymbolicLink() && targetAfter.nlink === 1 && targetAfter.dev === before.dev && targetAfter.ino === before.ino
        : targetAfter === null;
      if (parentAfter !== realParent || !unchanged) throw new Error('ACP filesystem target changed during write; refusing commit');
      await rename(temp, requested);
      created = false;
      return {};
    } finally {
      if (created) await unlink(temp).catch(() => {});
    }
  }
}
