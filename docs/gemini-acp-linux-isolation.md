# Gemini ACP Linux isolation architecture

Status: architecture decision; implementation is not enabled. Gemini remains experimental and non-production.

## Context

The ACP adapter already enforces a host-mediated filesystem proxy for text reads and writes and a launcher-generated Studio MCP allowlist. It deliberately refuses Claude-specific sandbox settings, tool allow/deny rules, extra read roots, session forking, and jobs whose filesystem policy has `allowNetwork: false`.

The platform launcher injects an `AgentRunner` through `createSharedCoreDeps`, so a Linux-specific Gemini runner can be introduced without changing the default Claude runner. Linux sandbox detection currently probes Bubblewrap and socat, including whether the required unprivileged namespaces can actually be created.

A critical distinction is required: `allowNetwork` is a job capability, while Gemini CLI itself needs outbound access to Google's model API. Treating those as the same permission either breaks Gemini or silently grants arbitrary network access to job tools.

## Decision

Do not wrap Gemini in a plain `bwrap --unshare-net` invocation and call that production isolation. That would block the model API as well as job networking. Do not run Gemini unsandboxed to preserve API access.

The Linux implementation must have two separately controlled network paths:

1. **Provider egress:** a narrow, host-controlled HTTPS CONNECT proxy used by the Gemini CLI to reach only explicitly approved Google authentication and model API endpoints required by the pinned CLI version.
2. **Job egress:** denied by default. If a job kind is granted external access, it must receive a separately scoped allowlist enforced by the host proxy. A single boolean must not implicitly grant unrestricted internet access.

The proxy must resolve hostnames itself, reject IP-literal destinations and private/link-local/loopback/reserved address ranges, enforce destination port policy, re-check resolved addresses, and apply exact or explicitly defined wildcard domain matching. It must not become a general-purpose open proxy. Proxy credentials or control tokens must not be exposed in model-visible output.

The Gemini process and its descendants must run inside Bubblewrap with:

- a new network namespace;
- a private PID namespace and new session;
- a read-only system/runtime view containing only required executables and shared libraries;
- a minimal, private HOME/config/cache view containing only the Gemini authentication state required by the pinned CLI;
- the project and linked codebases mounted read-only (filesystem edits continue through the host ACP proxy);
- the launcher-created MCP configuration and bridge token file mounted read-only at narrowly scoped paths;
- a private writable temporary directory;
- no host Docker socket, SSH agent socket, cloud credentials, platform data directory, or arbitrary host home mounts;
- a minimal environment, with server secrets scrubbed before process creation.

Bubblewrap must fail closed if namespaces, bind mounts, or any required mount cannot be established. There is no fallback to direct host execution. The MCP server is a child of the sandboxed Gemini process and must inherit the same restrictions; it must not be started outside the sandbox as a privileged sidecar.

## Why this is not implemented by a small runner change

The current launcher policy also contains Claude-specific tool rules and settings. Those cannot be translated into Gemini ACP grants by copying argument arrays. The Linux runner needs an explicit provider-neutral execution contract that carries filesystem roots, deny rules, job egress policy, approved provider endpoints, temporary paths, and environment policy.

In addition, the proxy design must account for the actual pinned Gemini CLI's authentication and endpoint behavior. Do not guess endpoint hostnames from generic Google documentation or allow broad `*.google.com` / `*.googleapis.com` patterns without observing and documenting the minimum required set. Authentication flows may use browser callbacks or additional endpoints; unsupported flows must be refused rather than widening access.

The existing ACP filesystem proxy remains the authority for project file operations. Bubblewrap's read-only project mount is defense in depth, not a replacement for the proxy's path validation, deny rules, symlink/hardlink protections, and atomic writes.

## Linux glob-deny enforcement decision

The current Bubblewrap command builder intentionally rejects every non-empty `denyWriteGlobs` policy. This is a required fail-closed guard, not a temporary test limitation that may be removed by mounting the files that happen to exist at launch time.

Bubblewrap bind mounts operate on concrete paths. A read-only bind for each current match does not protect a matching file created later in the run. Binding an entire matching parent directory read-only is also not equivalent: creative folders contain legitimate writable work/output paths, and proposal folders may contain other project data. Making those parents read-only would silently break valid jobs; leaving them writable would leave the protected log writable. Inotify-style post-write detection is not preventive enforcement and cannot replace the sandbox boundary.

The current launcher emits patterns for:
- core-owned creative metadata and conversation logs, including future `conversation.premerge-*.jsonl` copies;
- proposal `log.jsonl` files;
- nested agent configuration names anywhere below the project root.

These patterns must remain intact in the provider-neutral policy. Do not drop them, broaden write access, or claim that Bubblewrap enforces them.

A Linux implementation may proceed only after one of these approaches is implemented and adversarially tested:

1. **A mediated filesystem mount** (for example, a narrowly scoped FUSE filesystem) that evaluates every create/open/rename/link operation against the exact deny patterns and symlink policy. The daemon is a security-sensitive host component and needs its own threat model, lifecycle, permission boundary, and tests.
2. **An explicit writable-path redesign** in which the agent receives no broad project write mount and every legitimate writable directory is enumerated and mounted separately. This is viable only after auditing all job kinds and every tool's write destinations, including newly created work/output folders.
3. **A separately enforced host policy mechanism** whose pattern semantics and required privileges are supported on every target deployment. It must be tested on the actual service environment, not inferred from a privileged CI runner.

The first acceptance test for any approach must start with an absent protected filename, attempt to create it from inside the sandbox, then attempt rename/replace and hard-link aliases. It must also prove ordinary permitted writes still work. Tests must include nested configuration names and newly created creative/proposal folders. Until these pass, the Bubblewrap runner must reject policies with glob denies and Gemini must remain unavailable for those jobs.

## Implementation sequence

1. **Contract and policy tests**
   - Define provider-neutral execution isolation input separately from Claude's `settings`, `allowedTools`, `disallowedTools`, and `addDirs`.
   - Keep Claude behavior byte-for-byte unchanged through an adapter.
   - Add table-driven tests proving every launcher job kind's filesystem roots, deny rules, and egress classification.
   - Explicitly distinguish provider API egress from job egress.

2. **Bubblewrap command builder**
   - Build argv without a shell; validate every path and mount source.
   - Require canonical paths and reject symlinked mount sources unless the launcher explicitly authorizes their canonical target.
   - Add unit tests for every mount, environment variable, namespace flag, and fail-closed condition.
   - Do not implement arbitrary caller-supplied bind mounts.

3. **Restricted egress proxy**
   - Implement a host-owned proxy with a fixed, versioned endpoint allowlist.
   - Add tests for DNS rebinding, private IPs, IPv6 local ranges, redirects, IP literals, disallowed ports, wildcard boundaries, and malformed CONNECT requests.
   - Prove the sandbox cannot reach host services except the proxy socket.
   - Capture and review the pinned Gemini CLI's actual network destinations before enabling any endpoint.

4. **Runner and launcher integration**
   - Spawn Gemini only through the Linux isolation adapter when the launcher requires sandboxing.
   - Keep ACP filesystem requests host-mediated and keep native terminal requests denied.
   - Verify the MCP child inherits the namespace and cannot read host paths or credentials.
   - Preserve cancellation, process-group cleanup, timeout, and secret scrubbing.

5. **Acceptance**
   - Run unit and adversarial tests on Ubuntu 24.04 with unprivileged user namespaces enabled.
   - Run a pinned real Gemini CLI test and verify only documented provider endpoints are reachable.
   - Exercise creative, console, read-only, linked-codebase, and helper job kinds.
   - Produce a real project composition and render, then inspect output validity.
   - Keep macOS and Windows Gemini launches disabled until they have their own independently tested isolation adapters.

## Explicit non-goals

- Do not replace or weaken Claude Code's existing sandbox.
- Do not enable Gemini by default or expose a user-facing provider selector.
- Do not interpret ACP permission titles as authorization.
- Do not give the Gemini process unrestricted host networking.
- Do not claim production readiness based solely on fake ACP tests or green TypeScript/CI checks.

## Current safe state

The current runner continues to reject policy fields it cannot enforce. Linux CI proves the existing adapter and filesystem proxy tests pass; it does not yet prove OS-level Gemini isolation, restricted provider egress, real Gemini CLI compatibility, or end-to-end rendering.