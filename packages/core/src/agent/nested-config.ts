import { lstat, opendir, readdir, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * Decision 2066, point 3: agent configuration and instruction entries that could alter a run. At the project root, Claude
 * configuration is protected by the launcher and tripwire; Antigravity's `.agents` directory is also neutralized because
 * ACP sessions can execute workspace hooks before an ordinary permission request. Anywhere below the root, matching
 * entries are neutralized before a run and a new one after a run is a tamper.
 */
export const NESTED_AGENT_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude', '.mcp.json', '.agents'] as const;
const LOWER = new Set(NESTED_AGENT_NAMES.map((n) => n.toLowerCase()));
/** Any letter case: a case-insensitive volume (macOS, Windows) opens `claude.md` for `CLAUDE.md`. */
export const isAgentConfigName = (name: string): boolean => LOWER.has(name.toLowerCase());

/**
 * Entries walked before the scan gives up (fix round 1): an incomplete scan fails closed (the launcher refuses the run, or
 * quarantines the project after one), so the limit is high enough for any real project.
 */
export const NESTED_SCAN_LIMIT = 200_000;

export type NestedAgentConfig = string[] & { truncated: boolean };

/** Only folders inside, nothing else at any depth: there is nothing for Claude Code to read. Any doubt (a file, a link, an error) is a no. */
async function onlyFolders(dir: string, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  const st = await lstat(dir).catch(() => null);
  if (!st?.isDirectory()) return false;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return false;
  for (const e of entries) if (!e.isDirectory() || !await onlyFolders(join(dir, e.name), depth + 1)) return false;
  return true;
}

/**
 * Absolute paths of the agent configuration entries strictly below `projectDir` (the root's own are left to the protected-file
 * logic: the root `.claude` and the root `.git` are not entered; every other folder is, `node_modules`, `.cache` and a nested
 * `.git` included). Links are never followed: a link with a configuration name is a match itself. Folders are read as a
 * stream (`opendir`), never whole. `truncated` says the scan is incomplete: more than `limit` entries (200,000), or a folder
 * that could not be read (other than one that vanished meanwhile). Callers fail closed on it.
 *
 * One exception: a `.claude` holding only folders, directly in a video analysis's frames folder (`.studio/cache/analysis/<sha>/`,
 * which no agent may write). It is the mount point of the sandbox of an analysis running now, or left by one: another run of
 * the project that starts or ends meanwhile must neither rename it nor quarantine the project for it.
 */
export async function findNestedAgentConfig(projectDir: string, opts: { limit?: number } = {}): Promise<NestedAgentConfig> {
  const limit = opts.limit ?? NESTED_SCAN_LIMIT;
  const out = Object.assign([] as string[], { truncated: false });
  let seen = 0;
  const framesRoot = join(projectDir, '.studio', 'cache', 'analysis');
  const walk = async (dir: string, root: boolean): Promise<void> => {
    let handle;
    try { handle = await opendir(dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') out.truncated = true;
      return;
    }
    try {
      for await (const e of handle) {
        if (++seen > limit) { out.truncated = true; return; }
        if (isAgentConfigName(e.name)) {
          const path = join(dir, e.name);
          if ((!root || e.name === '.agents') && !(e.name === '.claude' && dirname(dir) === framesRoot && await onlyFolders(path))) out.push(path);
          continue;
        }
        if (e.isDirectory() && !(root && e.name === '.git')) await walk(join(dir, e.name), false);
        if (out.truncated) return;
      }
    } catch { out.truncated = true; } finally {
      // An early return leaves the handle open: close it (closing one already closed by the iterator throws).
      await handle.close().catch(() => {});
    }
  };
  await walk(projectDir, true);
  return out;
}

/**
 * Renames each entry to `<name>.disabled` (`.disabled-2`, … when taken), never overwriting anything. Returns the new paths, in
 * the order given; an entry already gone is skipped.
 */
export async function neutralizeNestedAgentConfig(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    for (let i = 1; ; i++) {
      const to = join(dirname(p), `${basename(p)}.disabled${i === 1 ? '' : `-${i}`}`);
      if (await lstat(to).then(() => true, () => false)) continue;
      try {
        await rename(p, to);
        out.push(to);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw err;
      }
      break;
    }
  }
  return out;
}
