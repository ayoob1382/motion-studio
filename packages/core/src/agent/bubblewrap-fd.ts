import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { posix } from 'node:path';

export interface PinnedBubblewrapMountSources {
  /** Bubblewrap argv with each host mount source replaced by an inherited FD path. */
  args: string[];
  /** Numeric parent descriptors for child stdio entries 3..N. */
  stdio: number[];
  /** Close the parent copies after spawn has inherited them, or on spawn failure. */
  close(): Promise<void>;
}

/**
 * Pin every --bind/--ro-bind source to an inherited, verified file descriptor (directory, regular file, or /dev/null).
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

      const components = canonical.split('/').filter(Boolean);
      const leaf = components.pop();
      if (!leaf) throw new Error('Bubblewrap refuses the host root as a mount source');
      let parent = await open('/', constants.O_RDONLY | constants.O_DIRECTORY);
      let sourceHandle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        for (const component of components) {
          const next = await open(
            `/proc/self/fd/${parent.fd}/${component}`,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          await parent.close();
          parent = next;
        }
        sourceHandle = await open(
          `/proc/self/fd/${parent.fd}/${leaf}`,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        const info = await sourceHandle.stat();
        const isAllowedDirectory = info.isDirectory();
        const isAllowedFile = info.isFile() && info.nlink === 1;
        // The null device is the sole permitted special-file source: it masks
        // an exact denied-read target without exposing any host data.
        const isAllowedNullDevice = canonical === '/dev/null' && info.isCharacterDevice();
        if (!isAllowedDirectory && !isAllowedFile && !isAllowedNullDevice) {
          throw new Error('Bubblewrap mount source must be a directory, an unlinked regular file, or /dev/null');
        }
        const pinnedPath = await realpath(`/proc/self/fd/${sourceHandle.fd}`);
        if (pinnedPath !== canonical) {
          throw new Error('Bubblewrap mount source changed while it was being pinned');
        }
        pinned.push(sourceHandle);
        sourceHandle = undefined;
        rewritten[mount.index] = `/proc/self/fd/${pinned.length + 2}`;
      } finally {
        await sourceHandle?.close();
        await parent.close();
      }
    }
  } catch (error) {
    await Promise.all(pinned.map((fd) => fd.close()));
    throw error;
  }

  let closed = false;
  return {
    args: rewritten,
    stdio: pinned.map((fd) => fd.fd),
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all(pinned.map((fd) => fd.close()));
    },
  };
}
