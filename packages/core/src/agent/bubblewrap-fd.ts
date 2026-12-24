import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { posix } from 'node:path';

export interface PinnedBubblewrapMountSources {
  /** Bubblewrap argv with each host mount source replaced by an inherited FD path. */
  args: string[];
  /** Node spawn stdio entries for child descriptors 3..N. */
  stdio: Array<import('node:child_process').StdioOptions>;
  /** Close the parent copies after spawn has inherited them, or on spawn failure. */
  close(): Promise<void>;
}

/**
 * Pin every --bind/--ro-bind source to an open directory descriptor.
 *
 * Path components are opened one at a time relative to the preceding pinned
 * directory and with O_NOFOLLOW. This prevents a symlink swap in an ancestor
 * from redirecting a later component lookup. A final /proc/self/fd realpath
 * comparison detects replacement during the walk. The returned descriptors
 * must be passed as child stdio entries 3..N; close the parent copies only
 * after spawn has inherited them.
 *
 * This helper only pins mount sources. It does not sandbox a process, validate
 * the complete policy, or make Bubblewrap safe to launch on its own.
 */
export async function pinBubblewrapMountSources(args: string[]): Promise<PinnedBubblewrapMountSources> {
  const pinned: Array<Awaited<ReturnType<typeof open>>> = [];
  const rewritten = [...args];
  const mountSources: Array<{ index: number; path: string }> = [];

  for (let i = 0; i < rewritten.length; i++) {
    if (rewritten[i] !== '--bind' && rewritten[i] !== '--ro-bind') continue;
    const sourceIndex = i + 1;
    const source = rewritten[sourceIndex];
    const destination = rewritten[sourceIndex + 1];
    if (!source || !destination || !posix.isAbsolute(source) || posix.normalize(source) !== source) {
      throw new Error('Bubblewrap mount source must be a canonical absolute path');
    }
    mountSources.push({ index: sourceIndex, path: source });
    i += 2;
  }

  try {
    for (const mount of mountSources) {
      const canonical = await realpath(mount.path);
      if (!posix.isAbsolute(canonical) || posix.normalize(canonical) !== canonical) {
        throw new Error('Bubblewrap mount source did not resolve to a canonical absolute path');
      }

      let current = await open('/', constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        for (const component of canonical.split('/').filter(Boolean)) {
          const next = await open(
            `/proc/self/fd/${current.fd}/${component}`,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          await current.close();
          current = next;
        }
        const pinnedPath = await realpath(`/proc/self/fd/${current.fd}`);
        if (pinnedPath !== canonical) {
          throw new Error('Bubblewrap mount source changed while it was being pinned');
        }
        pinned.push(current);
        rewritten[mount.index] = `/proc/self/fd/${pinned.length + 2}`;
      } catch (error) {
        await current.close();
        throw error;
      }
    }
  } catch (error) {
    await Promise.all(pinned.map((fd) => fd.close()));
    throw error;
  }

  let closed = false;
  return {
    args: rewritten,
    stdio: pinned.map((fd) => fd as unknown as import('node:child_process').StdioOptions),
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all(pinned.map((fd) => fd.close()));
    },
  };
}
