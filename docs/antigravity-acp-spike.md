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

## Global configuration risk

The workspace scan is not sufficient by itself. Google's ACP documentation states that `agy acp` also loads global hooks from `~/.gemini/config/hooks.json`; the CLI also discovers global MCP configuration, plugins, rules, and skills under the user's Gemini configuration folders. Those files are outside the project tree and are not neutralized by the current launcher scan.

A production runner must therefore use an isolated Antigravity configuration/home that contains only the credential material required for the signed-in account and no inherited global hooks, MCP servers, plugins, rules, or skills. The documented `--settings` flag overrides only `settings.json` keys; it does not redirect or disable those other global configuration sources. The exact credential files and a supported way to isolate the CLI's config root have not yet been verified. Do not copy guessed credential paths, inherit the user's global config, or launch the agent until this is solved and tested.

## MCP permission caveat

Antigravity CLI issues [#1450](https://github.com/google-antigravity/antigravity-cli/issues/1450) and [#2339](https://github.com/google-antigravity/antigravity-cli/issues/2339) report two relevant ACP permission failures:

- MCP tool calls have run without a corresponding `session/request_permission` request, even in default mode.
- In an ACP version, the built-in `run_command` tool wrote a file without a permission request even when `command(*)` was denied; the issue also reports that built-in tools cannot reliably be removed while retaining session MCP tools.

These are upstream bug reports, not proof that every current CLI release has the same behavior. They are enough to prohibit relying on ACP permission callbacks or CLI permission rules as the sole security boundary. The CLI's terminal sandbox is documented as isolating terminal commands; it is not proof that all built-in ACP capabilities are disabled or that the whole Antigravity process is network-isolated.

Any future runner must rely on all of the following together:

1. Per-session CLI settings allowing only the launcher's exact `studio` MCP tool list.
2. The private, launcher-generated stdio MCP configuration; no global or workspace MCP server may be merged into the run.
3. The Studio MCP server's own `MOTION_STUDIO_TOOLS` allowlist.
4. Authenticated bridge checks and Motion Studio's ApprovalBroker for sensitive operations.
5. Cancellation of every unknown, malformed, native shell, or otherwise unsupported ACP permission request.

The CLI's settings and ACP permission callback are defense in depth only. The server-side allowlist and broker remain authoritative. Any Antigravity tool that bypasses those server-side checks must have no direct project filesystem or privileged host capability to exploit.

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


## Additional CLI facts verified from current Google documentation

- The CLI supports a per-process settings override: `agy --settings <path-to-json> acp --sandbox`. The override is not saved to the user's global settings. The current smoke now pins the observed CLI version to `1.6.7` and exercises this settings-file path during the ACP handshake.
- `agentMode: ""` selects the documented default / Request Review mode; `toolPermission: "request-review"` asks before MCP tools unless an exact allow rule covers them. Permission precedence is Deny > Ask > Allow.
- MCP permission rules support exact `mcp(server/tool)` entries. The MCP configuration format also supports an `enabledTools` allowlist, but passing this through the ACP `session/new` schema has not yet been verified.
- A local interactive `agy` sign-in is reused by `agy acp`; without cached credentials the ACP client must support the authentication flow. GitHub CI deliberately does not attempt to sign into a user account.
- Antigravity's lazy MCP loader reads schemas and invokes `call_mcp_tool` with `ServerName`, `ToolName`, and `Arguments`. The new `acp-permissions.ts` helper has unit-tested support for this shape as well as Gemini's provider metadata, but it is not yet wired into an Antigravity runner and has not been verified against a live authenticated tool call.

References:
- [Antigravity CLI settings and flags](https://antigravity.google/docs/cli/reference/)
- [Antigravity permission rules](https://antigravity.google/docs/permissions/)
- [Antigravity MCP configuration and lazy loading](https://antigravity.google/docs/mcp/)
- [Antigravity ACP authentication and session behavior](https://antigravity.google/docs/ide/extensions/acp/)
- [Antigravity ACP issue #1450: MCP calls missing permission requests in a reported CLI version](https://github.com/google-antigravity/antigravity-cli/issues/1450)

## Provider egress endpoint research

Google now publishes a network allowlist for Antigravity. For personal consumer accounts, its documentation identifies `daily-cloudcode-pa.googleapis.com` and `aicode.googleapis.com` as consumer endpoints; it also identifies global client/discovery services such as `cloudcode-pa.googleapis.com`, plus Google sign-in hosts. Enterprise and Workspace deployments use additional, different orchestration endpoints.

This is useful evidence for a first endpoint inventory, not yet an approved proxy allowlist:
- The docs are written for corporate firewall allowlisting, not as a minimal process-specific egress contract.
- They do not prove which endpoints the exact pinned CLI build contacts for every login/model/image/quota path.
- DNS resolution, private-address rejection, redirects, TLS CONNECT behavior, and the proxy's inability to become an open relay still require implementation and adversarial tests.
- Do not copy the full corporate endpoint table into a production allowlist. Capture the pinned CLI's actual destinations and approve only the minimum required set for the selected personal-account flow.

Reference: [Google Antigravity networking and endpoints](https://antigravity.google/docs/business/networking/).

## Explicit non-goals

- Do not replace Claude Code as the default runner.
- Do not add a paid API or subscription.
- Do not expose a backend selector or mark Antigravity production-ready from a handshake or green CI alone.
- Keep PR #1 Draft and do not merge without explicit user approval.
