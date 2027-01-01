# Antigravity ACP compatibility and security spike

Status: protocol handshake verified; production runner is not implemented or enabled.

## Verified on GitHub Actions

- Installed the official Antigravity CLI on Ubuntu 24.04; observed version: 1.6.7.
- Started `agy acp --sandbox` over stdio.
- Sent ACP v1 `initialize` and received a valid response with `protocolVersion: 1`, `agentInfo.name: Antigravity ACP Server`, and the CLI version.
- The handshake required no Google account, OAuth, API key, or model turn.
- The compatibility smoke is a protocol test only; it does not prove authentication, model execution, MCP tool execution, or a render.

## Per-session least-privilege settings

`antigravity-settings.ts` builds a settings override from the launcher's exact Studio MCP tool allowlist:

- Forces `agentMode: ""` (Request Review) rather than relying on account-dependent defaults.
- Sets `toolPermission: "request-review"`.
- Enables the terminal sandbox.
- Allows only exact `mcp(studio/<tool>)` entries from the job allowlist.
- Denies all terminal commands and URL/network browsing actions.
- Leaves unlisted MCP tools unapproved; the ACP client must cancel unknown permission requests.

This is a settings builder and unit-tested policy projection. It is not yet wired into an Antigravity AgentRunner.

## Workspace hooks risk

Antigravity CLI issue #1449 reports that `agy acp` can execute a workspace's `.agents/hooks.json` before the workspace-trust check. The launcher previously scanned Claude configuration names only. This branch now:

- treats `.agents` as agent configuration;
- finds and neutralizes a root `.agents` directory as well as nested ones before a run;
- includes root `.agents` in the protected project directories and post-run tamper checks.

The change uses the launcher's existing fail-closed scan/neutralization path. CI must pass before this protection is considered verified.

## MCP permission caveat

Antigravity CLI issue #1450 reports an ACP version where MCP tool calls ran without a corresponding `session/request_permission` request, even in default mode. Therefore an ACP permission prompt cannot be the only authorization boundary.

Any future runner must rely on all of the following together:

1. Per-session CLI settings allowing only the launcher's exact `studio` MCP tool list.
2. The private, launcher-generated stdio MCP configuration; no global or workspace MCP server may be merged into the run.
3. The Studio MCP server's own `MOTION_STUDIO_TOOLS` allowlist.
4. Authenticated bridge checks and Motion Studio's ApprovalBroker for sensitive operations.
5. Cancellation of every unknown, malformed, native shell, or otherwise unsupported ACP permission request.

The CLI's settings are a defense in depth; the server-side allowlist and broker remain authoritative.

## Isolation gate: still blocked

Motion Studio's launcher passes a provider-neutral `executionIsolation` contract. The current Bubblewrap builder deliberately refuses:

- provider egress until a reviewed provider endpoint allowlist exists;
- job network access until a restricted egress proxy exists;
- non-empty `denyWriteGlobs` until exact enforcement exists.

Antigravity's `--sandbox` is a terminal sandbox, not proof that the CLI process's own Google model/auth traffic is restricted to approved endpoints. Do not equate terminal sandboxing with provider-process network isolation. Do not drop the isolation contract, bypass Bubblewrap checks, or launch the agent unsandboxed to make a demo work.

Before a live runner can be enabled, the project needs a pinned Antigravity CLI version, a reviewed minimum provider endpoint set, a restricted host egress proxy, a Bubblewrap integration that preserves that separate provider/job network policy, and adversarial tests for filesystem glob denials and workspace hooks.

## Next steps

1. Confirm CI for the `.agents` neutralization and settings tests.
2. Add adversarial tests that prove a root and nested `.agents/hooks.json` cannot run before or during a job, and that newly created `.agents` entries trigger the existing post-run tamper/quarantine behavior.
3. Probe the pinned Antigravity CLI with a controlled local MCP server to record actual tool-call and permission-request payloads. Do not infer identity from display titles.
4. Implement a provider-neutral ACP transport adapter only after the network-isolation contract can be enforced.
5. Run an authenticated, user-authorized real agent turn and produce a real Motion Studio MP4. Inspect the video against narration alignment, semantic relevance, animation correctness, and scene transitions.

## Explicit non-goals

- Do not replace Claude Code as the default runner.
- Do not add a paid API or subscription.
- Do not expose a backend selector or mark Antigravity production-ready from a handshake or green CI alone.
- Keep PR #1 Draft and do not merge without explicit user approval.
