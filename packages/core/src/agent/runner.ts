import type { AgentEvent, UsageRecord } from '@motion-studio/shared';

export interface AgentFilesystemPolicy {
  /** Canonical project root selected by the launcher (not a path supplied by the model). */
  projectRoot: string;
  /** Roots the ACP client may read. Every request must still be canonicalized and checked against deny rules. */
  readRoots: string[];
  /** Roots the ACP client may write. Empty means read-only. */
  writeRoots: string[];
  /** Explicit deny lists; deny always overrides an allowed root. */
  denyReadFiles: string[];
  denyReadDirs: string[];
  denyWriteFiles: string[];
  denyWriteDirs: string[];
  /** Patterns that a future proxy must enforce exactly; unsupported patterns must fail closed. */
  denyWriteGlobs: string[];
  /** Network is a separate capability; this field never grants terminal access. */
  allowNetwork: boolean;
}

export interface AgentTurnRequest {
  cwd: string;
  prompt: string;
  resumeSessionId?: string;
  /** With resumeSessionId: continue in a new session branched from it (used to restart from a past version). */
  forkSession?: boolean;
  addDirs?: string[];
  /** Host-generated provider-neutral filesystem policy. Never derive this from prompt/model output. */
  filesystemPolicy?: AgentFilesystemPolicy;
  /** Provider-neutral OS isolation contract, generated only by AgentLauncher. */
  executionIsolation?: import('./execution-isolation-policy.ts').AgentExecutionIsolationPolicy;
  model?: string;
  /**
   * Decision 2066, point 3: the setting sources Claude Code loads (`--setting-sources`, comma-joined). Absent: all of them,
   * as before. Platform runs pass `['user']`: no project or local settings, so a nested `.claude/settings.json` in the
   * working folder never loads (measured, probe question 5). Memory files (`CLAUDE.md`) are not settings.
   */
  settingSources?: string[];
  /** Claude Code settings for this turn (e.g. the sandbox), passed as --settings <json>. */
  settings?: Record<string, unknown>;
  /** Path of a private MCP configuration file ({ mcpServers: … }), passed with --strict-mcp-config. Never inline: it holds secrets. */
  mcpConfigPath?: string;
  /** MCP tool that answers permission prompts (replaces `--permission-prompts none`). */
  permissionPromptTool?: string;
  /** Extra environment variables for the agent process. */
  env?: Record<string, string>;
  /** Variables removed from the agent's environment (applied after `env`): secrets the core reads must never reach the agent. */
  unsetEnv?: string[];
  /** Permission rules the agent may use without asking (e.g. `Bash(node:*)`); omitted = only the default policy. */
  allowedTools?: string[];
  /** Permission rules that are always denied (e.g. read-only linked codebases: `Edit(//abs/path/**)`). */
  disallowedTools?: string[];
  /**
   * Phase 13: the effective capabilities for this turn (agent-capabilities.ts). Absent or both false: the prompt is
   * written and stdin closed at once, exactly as before. `liveInput` keeps stdin open until the final result, so `send`
   * can write; `interrupt` (only with `liveInput`) lets `interrupt` write a control request. Verified live on 2.1.301 (decision 804).
   */
  capabilities?: { liveInput: boolean; interrupt: boolean };
}

/**
 * Perimeter of spec §6.3 ("package manager e interpreti in locale") for creative turns: the agent can render
 * with these commands without asking. Anything else that would prompt is denied. Real approvals arrive in phase 4.
 */
export const AGENT_ALLOWED_TOOLS: readonly string[] = [
  'Bash(ffmpeg:*)', 'Bash(ffprobe:*)', 'Bash(node:*)', 'Bash(npm:*)', 'Bash(npx:*)', 'Bash(pnpm:*)',
  'Bash(python3:*)', 'Bash(pip:*)', 'Bash(pip3:*)', 'Bash(mkdir:*)', 'Bash(cp:*)', 'Bash(mv:*)',
];

/** Brand analysis: read the sites with WebFetch; files are downloaded with the `download_file` MCP tool; no interpreters or package managers. */
export const BRAND_ANALYSIS_TOOLS: readonly string[] = ['WebFetch', 'Bash(mkdir:*)', 'Bash(ffprobe:*)'];

/**
 * Phase 14: a brand analysis with at least one codebase source reads the codebases with these tools, each scoped to the
 * codebase folders (`Read(//<cb>/**)`, never bare: policy.ts). Grep is not among them (fix round 1, decision log).
 */
export const BRAND_CODEBASE_SCOPED_TOOLS: readonly string[] = ['Read', 'Glob'];
/** Denied to a brand analysis of codebases in every mode, and auto-denied by `approve`: no card ever offers them. */
export const BRAND_CODEBASE_DENIED_TOOLS: readonly string[] = ['Bash', 'Grep'];

/** Localize turns (Phase 12): read the project, nothing else (they write only through `submit_localization`). */
export const LOCALIZE_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

/** Asset descriptions: read the files and inspect media; nothing else. */
export const DESCRIBE_TOOLS: readonly string[] = ['Read', 'Bash(ffmpeg:*)', 'Bash(ffprobe:*)'];

export interface AgentRunResult {
  status: 'succeeded' | 'failed' | 'cancelled';
  sessionId?: string;
  error?: string;
  /** The CLI could not be started at all (missing binary or project folder, spawn error): never a resume error (Ruling V). */
  startFailed?: boolean;
  /** Set by AgentLauncher: the run's ledger record (per-run values), null when the run reported no usage at all. */
  usage?: UsageRecord | null;
}

export interface AgentRun {
  done: Promise<AgentRunResult>;
  cancel(): void;
  /**
   * SIGKILLs whatever is left of the run's process group (descendants that outlived the agent), also after a normal exit.
   * Called by the core once a run is over and before it touches the run's files. Optional: runners without groups omit it.
   */
  killGroup?(): void;
  /**
   * Phase 13: writes a user message into the running session. Resolves 'written' or 'closed' (live input off, stdin
   * already closed, or the process gone): never throws, never writes to a closed stdin.
   */
  send?(msg: { text: string; clientId: string }): Promise<'written' | 'closed'>;
  /**
   * Phase 13: asks the CLI to stop the current step. Resolves 'interrupted' on the acknowledgement, 'unsupported' (the
   * capability is off, the stream is closed, or the CLI refused), or 'timeout' (no acknowledgement within 5 s, or the
   * process went away first): never throws. After 'interrupted' the input stays open for the core's decision (see endInput).
   */
  interrupt?(): Promise<'interrupted' | 'unsupported' | 'timeout'>;
  /**
   * Phase 13: closes the session's input now (the core's "no redirect" after an interrupt). After an acknowledged
   * interrupt stdin stays open until `send` (a redirect), `endInput`, cancel, or a 45 s backstop. No-op when live input is off.
   */
  endInput?(): void;
  /**
   * Phase 13 (set by AgentLauncher for creative and console turns): aborts the core tools this run's agent is running now
   * (preview frames, provider calls, downloads) without ending the run; later calls get a fresh signal. Used by a redirect.
   */
  abortTools?(): void;
  /** Phase 13 (set by AgentLauncher): the capabilities this run was started with; absent or both false: none. */
  capabilities?: { liveInput: boolean; interrupt: boolean };
}

/** The plan's name for a running turn's handle. */
export type AgentRunHandle = AgentRun;

/** Agent-neutral contract; ClaudeCodeRunner is the first implementation. */
export interface AgentRunner {
  /** Provider account lifecycle: unset keeps the legacy Claude lease behavior; 'none' skips Claude account leasing. */
  readonly accountLease?: 'claude' | 'none';
  /** Live controls: unset uses the legacy Claude-version probe; 'none' disables live input and interrupt for this backend. */
  readonly liveControl?: 'claude-versioned' | 'none';
  start(req: AgentTurnRequest, onEvent: (e: AgentEvent) => void): AgentRun;
}
