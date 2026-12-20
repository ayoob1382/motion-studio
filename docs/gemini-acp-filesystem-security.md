# Gemini ACP filesystem and isolation plan

Status: design gate; Gemini remains experimental and is not selectable as a production backend.

## Goal

Give Gemini ACP only the same job-scoped file access that Motion Studio grants to the Claude runner, without forwarding Claude-specific settings or weakening the existing Claude path. A green CI run for the protocol adapter is not evidence of policy parity.

## Non-negotiable invariants

- Keep Claude Code as the default runner. Do not change the default or enable Gemini in the UI until the acceptance gates below pass.
- Do not expose host filesystem or terminal capabilities wholesale. ACP `terminal` remains disabled.
- Do not pass Claude settings JSON to Gemini as if it were an enforceable policy.
- Every filesystem request is evaluated by the host, not by the model or a prompt.
- Unknown ACP methods, malformed paths, unsupported permission requests, and policy parse failures fail closed.
- The launcher-generated MCP allowlist and ApprovalBroker remain the only route to Motion Studio application actions. Filesystem access must not bypass them.

## Provider-neutral job policy

Add a typed policy object to the runner contract, constructed by the launcher from the same inputs used by `buildAgentPolicy`. It must describe:

- the canonical working directory and its accepted lexical spelling;
- read-only roots (linked codebases and job-specific frame directories);
- writable roots (the project working directory only for job kinds that can edit);
- exact denied read files/directories and exact denied write files/directories;
- protected project metadata, transparency logs, run temp paths, server data, home secrets, and config paths;
- whether the job is read-only and whether any external network access is allowed.

Keep the existing Claude `settings`, `allowedTools`, `disallowedTools`, and `addDirs` as Claude-specific projections of this policy during migration. Do not infer policy from prompt text.

## ACP filesystem proxy

Implement only `fs/read_text_file` and `fs/write_text_file` initially.

For every request:

1. Validate the ACP parameter shape and reject empty paths, NUL bytes, and unsupported URI schemes.
2. Resolve relative paths against the job working directory; normalize and canonicalize them.
3. Resolve existing symlinks and verify the resulting target remains inside an explicitly granted root. For a not-yet-existing write target, resolve the nearest existing parent and verify the final target remains inside the writable root.
4. Check both the requested spelling and resolved target against deny rules. A denied match always wins over an allow.
5. Reject symlink escapes, traversal outside granted roots, writes to read-only roots, writes to protected paths, and reads of secrets/server data.
6. Use bounded text reads and reject binary/oversized content. Apply line/limit parameters only after validating their types and bounds.
7. For writes, use restrictive file permissions, avoid following a final symlink, and use an atomic temporary-file/rename strategy where supported. Re-check the parent immediately before committing.
8. Return protocol errors without leaking host paths, secret values, or token-file locations into model-visible diagnostics.

Glob deny rules must be expanded or matched with a tested, platform-independent implementation. Do not silently drop patterns that the ACP proxy cannot represent. If any rule cannot be enforced exactly, refuse that job on Gemini.

## Permissions and execution

- Native shell, terminal, and arbitrary filesystem permission requests remain cancelled.
- Studio MCP permission requests require structured server/tool identity metadata and the per-job allowlist; the MCP server and ApprovalBroker independently enforce authorization.
- Do not trust ACP display titles as tool identity.
- Do not enable Gemini jobs requiring shell commands until a separate OS-isolated execution design is implemented and tested. A prompt-level restriction is not a sandbox.
- Preserve the existing environment scrub: no Claude credentials, Motion Studio bridge token contents, or server cloud credentials may reach the Gemini process.

## Required tests before enabling Gemini

### Path and filesystem tests
- lexical `..` traversal and absolute-path escape;
- symlink escape on both read and write;
- symlink that resolves to a denied file inside an otherwise allowed root;
- protected project files/directories and transparency-log glob patterns;
- home secrets, config directory, server-denied paths, and codebase secrets;
- linked codebase reads allowed but writes denied;
- read-only job kinds cannot write anywhere;
- writable creative job can write only within the project and outside denied paths;
- nonexistent write target with a symlinked parent;
- race/re-check behavior when a parent is replaced between validation and write;
- malformed parameters, binary data, oversized files, and line/limit boundaries.

### ACP and integration tests
- native terminal and filesystem permission requests remain denied;
- only allowlisted studio MCP tools can be approved;
- missing/foreign/malformed tool metadata is denied;
- real Gemini CLI integration test on a pinned supported version verifies the exact metadata and filesystem request behavior;
- cancellation, timeout, child-process cleanup, and secret scrubbing;
- representative job kinds: creative, console, brand analysis, describe, localize, brief, video analysis, subtitle translation, and linked-codebase jobs.

## Release gate

Gemini is production-eligible only when the policy proxy and all tests above pass on Linux and macOS, the pinned real-CLI integration test passes, and a real end-to-end project run can read source assets, create/edit a composition, invoke only approved Studio tools, render, and produce a valid output. Until then, keep Gemini behind an experimental, non-default development seam and keep the user-facing backend selector disabled.
