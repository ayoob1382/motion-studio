# Linux denyWriteGlobs: implementation design

Status: design only. No FUSE adapter is implemented or enabled. Bubblewrap must continue to reject non-empty `denyWriteGlobs`.

## Findings from the current launcher

The Linux execution policy receives the same host-generated filesystem policy as the Claude policy. In particular:

- `writeRoots` grants the entire project root to creative and console jobs.
- `denyWriteGlobs` contains protected creative metadata/log paths, including future `conversation.premerge-*.jsonl` names; proposal activity logs; and nested agent configuration names.
- The ordinary creative job also needs to create and modify composition files, work folders, outputs, caches and other project assets.
- `detachProtectedLinks` and post-run tripwires are integrity/audit measures. They do not prevent a write during the run and are not substitutes for sandbox enforcement.

This means that mounting only the currently existing glob matches read-only is insufficient. A matching file created after sandbox startup would not be covered. Making all of `creatives/` or `brand/proposals/` read-only would also deny legitimate writes in those trees.

## Approach assessment

### FUSE-backed mediated workspace

A FUSE filesystem is the most plausible way to preserve the current broad project-write workflow while applying dynamic path rules. It is not automatically secure merely because it uses FUSE: every mutating operation must be mediated, and the daemon becomes part of the trusted computing base.

The daemon must expose only the selected project view and must evaluate the canonical relative path against the exact host-generated policy on every operation. It must not accept policy changes from the guest process.

Required operations to mediate include at least:

- create and open-for-write (including create/truncate/append flags);
- write, truncate, fallocate and copy-file-range where exposed;
- unlink, rmdir, mkdir and mknod;
- rename and rename-exchange;
- hard-link and symlink creation;
- chmod/chown and other metadata changes that can alter protected files;
- writable mmap, if supported by the chosen FUSE implementation.

Both the source and destination of rename/link operations must be checked. Directory operations must not permit a protected child to be replaced through its parent. Symlinks must be resolved without escaping the exported project root, and hard-link aliases must not permit writes to protected inodes.

### Writable-root redesign

This could avoid FUSE only if every job's legitimate write destinations are exhaustively enumerated and mounted separately. The current creative/console policy grants a broad project write root and allows shell tools, so this is not a drop-in replacement. It would require an explicit product-level restriction on what those jobs may write, plus an audit of every MCP tool, command and generated output path. Do not silently narrow existing functionality or claim parity without that audit.

### Post-run scanning

Scanning after a run, detaching hard links, reverting changes or tripwiring a project is useful defense in depth only. It cannot satisfy the requirement that protected paths are never writable during the run.

## FUSE acceptance gates

Do not connect Gemini to this adapter until all of these are demonstrated on the actual Ubuntu 24.04 deployment environment:

1. A protected glob target absent at startup cannot be created.
2. Existing protected targets cannot be opened for write, truncated, appended, unlinked or replaced.
3. Rename into and out of a protected name is denied.
4. Hard-link and symlink aliases cannot mutate protected content.
5. Nested protected agent configuration files and directories are denied, including newly created parent directories.
6. Ordinary permitted creative writes, atomic saves, cache writes and renderer output still work.
7. Read access to protected-but-readable logs remains available where the policy requires it.
8. The guest cannot access the backing host directory except through the mediated mount.
9. FUSE daemon crash, unmount, timeout or protocol error fails closed; no direct host-directory fallback is allowed.
10. Cancellation and cleanup cannot leave a writable mount or daemon behind.

Tests must run as an unprivileged service user with the same `/dev/fuse`, mount namespace, AppArmor and systemd constraints as production. A privileged GitHub Actions smoke test alone is not sufficient.

## Next implementation step

Before adding a dependency, select and pin a maintained FUSE implementation that supports the required Linux operations and works in the deployment environment. Build a minimal isolated prototype that exports a temporary directory, denies a policy-defined glob on create and rename, and allows a normal file write. Only after that prototype and adversarial tests pass should the adapter be connected to the existing Bubblewrap mount builder.

Until then, keep `denyWriteGlobs` rejection in `buildBubblewrapCommand`, keep Gemini fail-closed, and do not weaken the existing Claude sandbox or project policy.
