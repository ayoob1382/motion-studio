import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { isStrictlyInside, relativeInside, type InsidePathModule } from '../path-inside.ts';
import type { AgentEvent, PlatformActor, WorkspaceSettings } from '@motion-studio/shared';
import { SECRET_ENV } from '../secrets/vault.ts';
import type { ApprovalBroker } from '../approvals/broker.ts';
import { isAllowedRule, PermissionsStore } from '../approvals/permissions-store.ts';
import type { AgentBridge, BridgeContext } from '../bridge/bridge.ts';
import { codebaseHasGlobChars, findCodebaseSecrets, hasUnsafePathChars, ruleGlob } from '../codebases.ts';
import { assertAgentFolders, CodedError } from '../workspace-store.ts';
import { currentLocale, t } from '../i18n.ts';
import { buildAgentFilesystemPolicy, buildAgentPolicy, CACHE_DIR, sandboxPath, type AgentJobKind } from './policy.ts';
import { buildAgentExecutionIsolationPolicy } from './execution-isolation-policy.ts';
import { CREATIVE_CORE_COPY_GLOB, CREATIVE_CORE_FILES, creativeCoreFiles, detachProtectedLinks, PROPOSAL_LOG } from './protected-links.ts';
import { armTripwire, isEmptyCcWrites } from './run-tripwire.ts';
import { listEntries, listGitEntries, listWorkingFolder, removeNewEmptyEntries, removeNewEmptyGitEntries, removeNewEmptyWorkingEntries } from './sandbox-leftovers.ts';
import { findNestedAgentConfig, NESTED_AGENT_NAMES, NESTED_SCAN_LIMIT, neutralizeNestedAgentConfig } from './nested-config.ts';
import { IntegrityStore, ProjectQuarantinedError, snapshotDiff } from '../project-integrity.ts';
import type { AgentRun, AgentRunner, AgentRunResult, AgentTurnRequest } from './runner.ts';
import { CLAUDE_AUTH_ENV, claudeRoutingEnv, RunLockedError, type AgentRunHooks, type RunLease } from './run-hooks.ts';
import { capabilitiesFor } from './agent-capabilities.ts';
import type { SandboxSupport } from './sandbox.ts';
import { UsageLedger } from '../usage/usage-ledger.ts';
import { UsageTracker } from '../usage/usage-tracker.ts';

const RUN_DIR = 'run';
export const MCP_SERVER = 'studio';
/**
 * Decision 917: the agent's actions on the app, creative turns only (`agent-actions.ts`), with no confirmation card. Never
 * archive, delete, settings, keys or permissions.
 */
/** Phase 3 of the single agent: the coordinator's own tools (`group-turn.ts`); no other job has them. */
export const GROUP_TOOLS = ['list_variants', 'work_on_variants', 'add_variants'] as const;
export const APP_ACTION_TOOLS = ['update_brief', 'add_format', 'duplicate_format', 'name_formats', 'add_language', 'add_variant', 'discard_variant', 'restore_variant', 'set_pick', 'render_version', 'prepare_export'] as const;
/**
 * Decision 1640 (U9): the creative turn starts the subtitles job of its creative; Task 19: and corrects their text; Task 25:
 * adds a subtitle language (`subtitles-tools.ts`).
 */
export const SUBTITLE_TOOLS = ['start_subtitles', 'edit_subtitles', 'add_subtitle_language'] as const;
/** Decision 1421: a brief session's own tools (`brief-session.ts`); no other job has them. */
export const BRIEF_TOOLS = ['list_formats', 'source_format', 'fill_brief'] as const;
/**
 * Server phase 5: the review loop of a creative turn (`review-tools.ts`): read the client's notes, publish a version on the
 * review link, answer the notes. Listed for `creative` turns, but a run gets them only when its core has the platform's
 * review seam (`LauncherDeps.reviewTools`), and never a helper of a group turn (`agentToolsFor`). Not for `creative-group`:
 * the coordinator works on several variants, and which one to publish is not its call to guess (Task 4 ruling).
 */
export const REVIEW_TOOLS = ['check_feedback', 'share_with_client', 'reply'] as const;
export const MCP_TOOLS: Record<AgentJobKind, string[]> = {
  creative: ['report_progress', 'validate_composition', 'preview_frames', 'read_brand_kit', 'generate_image', 'tts', 'sound_effect', 'music', 'list_voices', 'stock_search', 'stock_download', 'fonts_fetch', ...APP_ACTION_TOOLS, ...SUBTITLE_TOOLS, ...REVIEW_TOOLS],
  console: ['report_progress', 'read_brand_kit', 'generate_image', 'tts', 'sound_effect', 'music', 'list_voices', 'stock_search', 'stock_download', 'fonts_fetch'],
  'brand-analysis': ['report_progress', 'read_brand_kit', 'fonts_fetch', 'download_file', 'inspect_site_fonts', 'import_codebase_file'],
  describe: ['report_progress'],
  // Phase 12: the translation turn. No composition-writing tool, no paid provider tool: the core makes the voices.
  localize: ['report_progress', 'submit_localization', 'preview_frames', 'read_brand_kit'],
  // Phase 15: the directions turn of a variant group. Its only tool hands the directions over: no write, no paid tool.
  'variant-directions': ['submit_variant_directions'],
  // Phase 3 of the single agent: the coordinator of a variant group. It reads, answers, asks (AskUserQuestion, through the
  // approval prompt) and hands the work to the variants' turns; the group-level app actions are its own. No paid tool.
  // Review minor 7: the brief-wide changes (brief, formats, languages) are the coordinator's, never a helper's.
  'creative-group': ['report_progress', 'read_brand_kit', ...GROUP_TOOLS, 'update_brief', 'add_format', 'name_formats', 'add_language', 'discard_variant', 'restore_variant', 'set_pick', 'render_version', 'prepare_export'],
  // Decision 1421: a brief session reads and fills the New creative form; it creates, renders and pays for nothing.
  brief: ['report_progress', 'read_brand_kit', ...BRIEF_TOOLS],
  // Decision 1493: a video analysis run writes its description of the frames, nothing else.
  'video-analysis': ['report_progress', 'write_video_analysis'],
  // Task 23: a subtitle translation hands its lines over, nothing else.
  'subtitles-translate': ['report_progress', 'submit_subtitle_translation'],
};

const REVIEW_TOOL_SET: ReadonlySet<string> = new Set(REVIEW_TOOLS);
/**
 * The `studio` tools a run of `kind` gets (its allowlist and MOTION_STUDIO_TOOLS): `MCP_TOOLS[kind]` without the review tools
 * when the core has no review seam (`reviewTools` false) or the run is a helper of a group turn.
 */
export function agentToolsFor(kind: AgentJobKind, o: { reviewTools: boolean; helper?: boolean }): string[] {
  const all = MCP_TOOLS[kind];
  return o.reviewTools && !o.helper ? [...all] : all.filter((x) => !REVIEW_TOOL_SET.has(x));
}

/** Characters that make Claude Code's sandbox read a path as a glob. */
export const GLOB_CHARS = /[[\]*?]/;
/**
 * Project entries the agent may never write, whatever the job or sandbox mode. `.motion-studio` (phase 7): a plugin's
 * private git lives there in a synced folder; the server never versions it, and the agent never plants one.
 */
const PROTECTED_PROJECT_DIRS = ['.git', '.claude', '.agents', '.studio', '.motion-studio'];
/** `.gitattributes` too (decisions log 141): it can drive a git filter, so it is tripwired; the core's own maintenance write is noted. */
const PROTECTED_PROJECT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.gitattributes', '.motion-studio.json'];
/** The intent journal of an asset rename (decisions log 339): the core reads it back at open, so it is named on its own besides `.studio`. */
export const RENAME_JOURNAL_FILE = '.studio/rename-journal.json';
/*
 * Transparency logs the UI shows as facts ("N commands ran in the sandbox", Activity): the core writes them from outside
 * the sandbox, the agent must never alter them. Per creative: CREATIVE_CORE_FILES; per brand proposal: PROPOSAL_LOG.
 * Protected for every job, for every creative and proposal.
 */
/** Secrets the core reads from its own environment: never inherited by the agent (nor by the MCP server it starts). */
const AGENT_UNSET_ENV = [...SECRET_ENV];
/** Task 6: on the server, every variable with these prefixes is also left out (the platform's settings, cloud credentials). */
const SERVER_ENV_PREFIXES = ['S3_', 'PLATFORM_', 'AWS_'];
/**
 * Task 6: an isolated run's temporary folders, inside the project's cache (writable, git-ignored, never mirrored). Final
 * review A-C1: each run has its own `<project>/.cache/tmp/run-<random>` (CLAUDE_CODE_TMPDIR), removed after it; phase 8a: its
 * TMPDIR is a short `/tmp/ms-<workspace hex>/r-<random>` (Claude Code's Unix sockets), removed after it too.
 */
export const RUN_TMP_DIR = 'tmp';
/** Final review A-I2: denied to the agent's file tools on the server, never put in the sandbox's denyRead (it has its own). */
export const PROC_DIR = '/proc';

/** The run is refused: the server runs agents only isolated, and the isolation is not active (409 `isolation-unavailable`). */
export class IsolationUnavailableError extends CodedError {
  constructor() {
    super(409, t().jobs.isolationUnavailable, 'isolation-unavailable');
    this.name = 'IsolationUnavailableError';
  }
}
/** Server phase 4, Task 5: how many times one run may move to another Claude account (limit or refused token). */
export const MAX_ACCOUNT_SWITCHES = 5;

/** `HH:MM` of `at` (ms) in the app's language, for "the work continues at …". */
export function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit' });
}

export interface LauncherDeps {
  runner: AgentRunner; bridge: AgentBridge; approvals: ApprovalBroker;
  /** Cached by the caller. */
  sandbox: () => Promise<SandboxSupport>;
  settings: () => Promise<WorkspaceSettings>;
  configDir: string;
  /** Defaults to os.homedir(). */
  home?: string;
  /** The path rules of the containment checks (decision 1976); defaults to the platform's. Tests pass `path.win32`. */
  pathModule?: InsidePathModule;
  /** e.g. [process.execPath, '/…/server.mjs']; null disables MCP and approvals. */
  mcpCommand: string[] | null;
  /** Extra env of the MCP server process (e.g. ELECTRON_RUN_AS_NODE=1 when the command is Electron's binary). Never overrides the Motion Studio variables. */
  mcpEnv?: Record<string, string>;
  /** Quarantine and last-good state (decisions log 141); defaults to one in `configDir`. Share one per config folder: it caches records. */
  integrity?: IntegrityStore;
  /** Where every run's token and cost usage is recorded (`<project>/.studio/usage.jsonl`); defaults to a private one. */
  usageLedger?: UsageLedger;
  /**
   * Phase 13: the installed Claude Code version (`claude --version`), cached by the caller; null or absent = unknown,
   * which keeps live input and interrupt off whatever the settings say (agent-capabilities.ts, decision 804).
   */
  claudeVersion?: () => Promise<string | null>;
  /**
   * Final wave P9: holds the workspace settings for a run without the sandbox (WorkspaceStore.guardSettings); the returned
   * function, called once the run is over, says whether the agent changed them and whether that was undone. Absent or null:
   * no workspace (nothing to guard).
   */
  guardSettings?: () => Promise<(() => Promise<{ changed: boolean; reverted: boolean; holdBroken?: boolean }>) | null>;
  /**
   * Decision 2066, point 3: every run loads the user's settings only (`--setting-sources user`), never the project's nor a
   * nested `.claude` in its working folder. Set by the platform (ServerDeps.userSettingsOnly); absent or false: all sources,
   * the single-user desktop behaviour.
   */
  userSettingsOnly?: boolean;
  /** Test seam: the entry budget of the nested agent configuration scan (default NESTED_SCAN_LIMIT, 200,000). */
  nestedScanLimit?: number;
  /**
   * Server phase 4, Task 5: the Claude account of each run (the platform's leases: rotation, fallback, run records, audit).
   * Absent (single-user, tests): the `claude` process runs with the server's own login, as before.
   */
  runHooks?: AgentRunHooks;
  /** Who started the job being launched (the queue's actor scope); absent or null: nobody (single-user, a system job). */
  currentActor?: () => PlatformActor | null;
  /**
   * Server phase 4, Task 6 (spec §10): no run without the sandbox. A run the sandbox would not cover (not available, or a
   * caller's `sandboxed: false`) is refused with IsolationUnavailableError, before anything is held or spawned. Each run
   * also gets its own temp folders (CLAUDE_CODE_TMPDIR in `<project>/.cache/tmp`, TMPDIR in `/tmp/ms-<workspace hex>/r-*`) and no `S3_*`, `PLATFORM_*`, `AWS_*` variable. The core always passes it
   * (ServerDeps.requireSandbox, default true; `false` is a test-only seam). Absent here (launcher unit tests): a run without
   * the sandbox is allowed.
   */
  requireSandbox?: boolean;
  /**
   * Server phase 6 (R10): the folder no stored "Always" rule may cover nor contain (ServerDeps.rulesProtectedDir, the
   * platform's `<dataDir>`). Absent: `configDir`.
   */
  rulesProtectedDir?: string;
  /** Task 6: the server's data a run of `projectDir` must never read (PolicyInput.serverDeny), computed per run. */
  isolation?: (projectDir: string) => Promise<{ dirs: string[]; files: string[]; runTmpParent?: string }>;
  /**
   * Server phase 5: the core has the platform's review seam (`ServerDeps.review`), so creative turns get REVIEW_TOOLS. Absent
   * or false: they are left out of every run's tools (the single-user core has no review links).
   */
  reviewTools?: boolean;
}

/** Phase 13: the jobs whose turns can take messages or an interrupt while they run (spec §2; never brand analysis, describe, localize). */
/** Phase 3 of the single agent: the coordinator of a group takes messages while it runs, as a creative turn does. */
/** Decision 1421: so does a brief session. */
const LIVE_JOB_KINDS: ReadonlySet<AgentJobKind> = new Set(['creative', 'console', 'creative-group', 'brief']);
export interface LaunchInput {
  kind: AgentJobKind; jobId: string; projectSlug: string; projectDir: string; creativeSlug?: string | null;
  codebases?: string[]; protectedFiles?: string[];
  /** Brand analysis of codebases: the analysis also has a website source (WebFetch stays); see PolicyInput.brandWebsite. */
  brandWebsite?: boolean;
  /** Extra folders the agent must never write (e.g. a creative's earlier `outputs/v*` folders); both spellings are protected. */
  protectedDirs?: string[];
  request: Pick<AgentTurnRequest, 'prompt' | 'resumeSessionId' | 'forkSession' | 'model'>;
  onEvent(e: AgentEvent): void;
  validateComposition?: BridgeContext['validateComposition'];
  previewFrames?: BridgeContext['previewFrames'];
  /** Localize turns (Phase 12): the handler of `submit_localization`. */
  submitLocalization?: BridgeContext['submitLocalization'];
  /** Directions turns (Phase 15): the handler of `submit_variant_directions`. */
  submitVariantDirections?: BridgeContext['submitVariantDirections'];
  /** Brand analysis: the job's language and where its tools' notes go (see BridgeContext). */
  locale?: BridgeContext['locale'];
  addNotes?: BridgeContext['addNotes'];
  /** Creative turns: the brief's services read at the turn's start (see BridgeContext). */
  services?: BridgeContext['services'];
  /** Creative turns (decision 917): what the agent's app actions act on (see BridgeContext). */
  appScope?: BridgeContext['appScope'];
  /** Phase 3: the coordinator's own tools (`creative-group` jobs only, see BridgeContext). */
  groupTools?: BridgeContext['groupTools'];
  /** Decision 1421: the brief session the run fills (`brief` jobs only, see BridgeContext). */
  briefScope?: BridgeContext['briefScope'];
  /** Decision 1468: the analysis run's scope (`video-analysis` jobs only, see BridgeContext). */
  videoAnalysisScope?: BridgeContext['videoAnalysisScope'];
  /** Task 23: the translation run's scope (`subtitles-translate` jobs only, see BridgeContext). */
  subtitleTranslateScope?: BridgeContext['subtitleTranslateScope'];
  /** `video-analysis` jobs: the absolute folders the run may read (the frames), see PolicyInput.readDirs. */
  readDirs?: string[];
  /** What the run's ledger line is about (a creative's version and fix-loop attempt); null for other jobs. */
  usage?: { version: number | null; attempt: number | null };
  /**
   * The sandbox decision the caller already put in the prompt. It can only downgrade: `false` runs the job unsandboxed,
   * `true` never claims a sandbox the launcher does not detect itself. Callers must take it from `launcher.sandboxed()`,
   * so a prompt never says "sandboxed" for a job that is not (if the sandbox vanished meanwhile, the job runs without it).
   */
  sandboxed?: boolean;
  /**
   * Where a warning about this run goes (e.g. the creative's chat): today, protected files found with a second name on disk
   * (a hard link) before or after the run, which the launcher detached. Without it the warning is sent as a progress event.
   */
  onWarning?: (text: string) => void | Promise<void>;
  /**
   * Server phase 4, Task 5 (fix round 1): the job's own signal. Cancelling the job before `start` returns (while the run
   * waits for a Claude account's reset) stops the wait and spawns nothing; `start` then rejects.
   */
  signal?: AbortSignal;
}

async function existingLogFiles(root: string, creativeSlug?: string | null): Promise<string[]> {
  const out: string[] = [];
  const dirs = async (parent: string) => {
    const names = (await readdir(parent).catch(() => [])).filter((n) => !n.startsWith('.'));
    const checked = await Promise.all(names.map(async (n) => ((await lstat(join(parent, n)).catch(() => null))?.isDirectory() ? n : null)));
    return checked.filter((n): n is string => n !== null);
  };
  const slugs = new Set(await dirs(join(root, 'creatives')));
  if (creativeSlug) slugs.add(creativeSlug);
  for (const s of slugs) out.push(...await creativeCoreFiles(join(root, 'creatives', s)));
  for (const id of await dirs(join(root, 'brand', 'proposals'))) out.push(join(root, 'brand', 'proposals', id, PROPOSAL_LOG));
  return out;
}

/** The only place that starts the agent: applies the job's policy, the project's rules, the MCP server and the UI prompts. */
export class AgentLauncher {
  private readonly usageLedger: UsageLedger;
  /** Jobs already told that their workspace path has glob characters (a creative job launches once per attempt). */
  private readonly weakRootWarned = new Set<string>();
  /** Quarantine and last-good state per project, in the config folder (decisions log 141); also the one Git consults. */
  readonly integrity: IntegrityStore;
  constructor(private readonly deps: LauncherDeps) {
    this.usageLedger = deps.usageLedger ?? new UsageLedger();
    this.integrity = (deps.integrity ?? new IntegrityStore(deps.configDir)).activate();
  }

  /** True when agents get the `studio` MCP server (bridge listening and a command to start it). */
  mcpActive(): boolean { return Boolean(this.deps.bridge.origin && this.deps.mcpCommand?.length); }
  /** Server phase 5: creative turns have the review tools (the `studio` server is active and the core has the review seam). */
  reviewToolsActive(): boolean { return this.mcpActive() && this.deps.reviewTools === true; }

  /**
   * True when a job started now runs in the sandbox: what prompts may claim about the environment. Server phase 6: the
   * sandbox has no `off` mode any more (a stored `off` is read as `auto`), so this is the system's support alone.
   */
  async sandboxed(): Promise<boolean> {
    return (await this.deps.sandbox()).available;
  }

  /**
   * Phase 13: what a run of `kind` started now would get (the same computation as `start`): on only for creative and
   * console turns, for a Claude Code version verified live and with the workspace settings on (decision 804).
   */
  async liveCapabilities(kind: AgentJobKind, read?: WorkspaceSettings): Promise<{ liveInput: boolean; interrupt: boolean }> {
    const settings = read ?? await this.deps.settings();
    if (this.deps.runner.liveControl === 'none' || !LIVE_JOB_KINDS.has(kind) || !(settings.agentLiveInput || settings.agentInterrupt)) return { liveInput: false, interrupt: false };
    const c = capabilitiesFor(await this.deps.claudeVersion?.().catch(() => null) ?? null, { liveInput: settings.agentLiveInput, interrupt: settings.agentInterrupt });
    return { liveInput: c.liveInput, interrupt: c.interrupt };
  }

  async start(i: LaunchInput): Promise<AgentRun> {
    // Read first, inside the job's actor scope (the queue runs each job in it).
    const actor = this.deps.currentActor?.() ?? null;
    // Claude account rotation is a provider-specific concern, not a prerequisite for every AgentRunner.
    const runHooks = this.deps.runner.accountLease === 'none' ? undefined : this.deps.runHooks;
    // Decision 790, last line: every caller refuses a project or workspace folder whose path (or real path) has glob
    // characters before it gets here; with one, the protected-file rules below would not match (decision 780).
    await assertAgentFolders(i.projectDir, dirname(i.projectDir));
    // A quarantined project gets no agent (its .claude/.mcp.json/CLAUDE.md may be tampered); it clears by itself once
    // the protected files match the recorded state again.
    await this.integrity.assertUsable(i.projectDir);
    const settings = await this.deps.settings();
    const detected = (await this.deps.sandbox()).available;
    const sandbox = i.sandboxed === false ? false : detected;
    if (this.deps.requireSandbox && !sandbox) throw new IsolationUnavailableError();
    const autoApproveAtStart = settings.autoApproveSandboxed === true;
    // Phase 13 (decision 804): on for a verified Claude Code version (2.1.301+) unless the settings switch it off.
    // Both off: the request carries no capabilities and the runner behaves exactly as before.
    const liveCaps = await this.liveCapabilities(i.kind, settings);
    const capabilities = liveCaps.liveInput || liveCaps.interrupt ? liveCaps : null;
    const home = this.deps.home ?? homedir();
    const { configDir, bridge, mcpCommand, approvals } = this.deps;
    // The file is agent-reachable in the fallback mode: only rules that "Sempre" could have produced are honoured;
    // provider rules are checked by the core before paid calls, they are not agent permissions.
    const stored = await new PermissionsStore(i.projectDir).list().catch(() => []);
    const rules = stored.map((r) => r.rule).filter((r) => !r.startsWith('provider:') && isAllowedRule(r, { home, configDir: this.deps.rulesProtectedDir ?? configDir, workspaceRoot: dirname(i.projectDir) }));
    // Files the core or a later turn executes or loads outside the sandbox: .studio holds the project's permissions
    // (the agent must never grant itself more), .git hooks/config run on every commit, .claude / CLAUDE*.md / .mcp.json
    // configure the next agent turn.
    const realDir = await realpath(i.projectDir).catch(() => i.projectDir);
    const roots = [...new Set([i.projectDir, realDir])];
    const protectedDirs = roots.flatMap((d) => PROTECTED_PROJECT_DIRS.map((n) => join(d, n)));
    // The workspace's own .studio (settings.json: sandbox mode, paid-provider confirmation, the Phase 13 opt-ins) is never
    // the agent's to write: the workspace is the project folder's parent, under its plain and its real spelling (final wave
    // P9: when the project folder itself is a link, the target's parent is not the workspace; it stays protected too).
    const workspace = dirname(i.projectDir);
    const workspaceReal = await realpath(workspace).catch(() => workspace);
    protectedDirs.push(...[...new Set([workspace, workspaceReal, dirname(realDir)].map((d) => join(d, '.studio')))]);
    // Caller-supplied files get both spellings (plain and realpath) like the project entries.
    const spellings = (f: string) => {
      // Decision 1976: platform-aware containment (on Windows `\`, `/` and case all count the same way the file system does).
      const rel = realDir !== i.projectDir ? relativeInside(f, i.projectDir, this.deps.pathModule) : null;
      return rel ? [f, join(realDir, rel)] : [f];
    };
    const protectedFiles = [...(i.protectedFiles ?? []).flatMap(spellings), ...roots.flatMap((d) => [...PROTECTED_PROJECT_FILES, RENAME_JOURNAL_FILE].map((n) => join(d, n)))];
    protectedDirs.push(...(i.protectedDirs ?? []).flatMap(spellings));
    // Spec 1485 (decision 1499): the video analyses are the core's (and the user's, from the library): no agent job writes them,
    // except the user's own console.
    if (i.kind !== 'console') protectedDirs.push(...roots.map((d) => join(d, 'assets', '.analysis')));
    const logGlobs = roots.flatMap((d) => [
      ...CREATIVE_CORE_FILES.map((n) => `${ruleGlob(join(d, 'creatives'))}/*/${n}`),
      `${ruleGlob(join(d, 'creatives'))}/*/${CREATIVE_CORE_COPY_GLOB}`,
      `${ruleGlob(join(d, 'brand', 'proposals'))}/*/${PROPOSAL_LOG}`,
    ]);
    // Sandbox denyWrite: the concrete files that exist now (plus this job's own creative) work everywhere. macOS also
    // expands globs there (seatbelt regex), Linux/WSL skip them, so the globs are added too. Any `[ ] * ?` in a path makes
    // the sandbox read it as a glob, so every literal part goes through sandboxPath (concrete paths in the policy, here the
    // roots of the globs). The Edit/Write rules use escaped globs always.
    const sandboxGlobs = roots.flatMap((d) => [
      ...CREATIVE_CORE_FILES.map((n) => `${sandboxPath(join(d, 'creatives'))}/*/${n}`),
      `${sandboxPath(join(d, 'creatives'))}/*/${CREATIVE_CORE_COPY_GLOB}`,
      `${sandboxPath(join(d, 'brand', 'proposals'))}/*/${PROPOSAL_LOG}`,
    ]);
    // Decision 2066, point 3: no agent configuration anywhere below the root either (the root's own are protected above). The
    // Edit/Write rules hold on every platform; the sandbox's denyWrite globs only on macOS (Linux/WSL skip globs), where the
    // scan after the run is what catches one.
    logGlobs.push(...roots.flatMap((d) => NESTED_AGENT_NAMES.flatMap((n) => [`${ruleGlob(d)}/**/${n}`, `${ruleGlob(d)}/**/${n}/**`])));
    sandboxGlobs.push(...roots.flatMap((d) => NESTED_AGENT_NAMES.flatMap((n) => [`${sandboxPath(d)}/**/${n}`, `${sandboxPath(d)}/**/${n}/**`])));
    const logFiles = (await Promise.all(roots.map((d) => existingLogFiles(d, i.creativeSlug)))).flat();
    protectedFiles.push(...logFiles);
    const mcpOn = this.mcpActive();
    // Aborted on cancel and when the run settles: provider calls started by the agent's tools stop with the job.
    const abort = new AbortController();
    // Phase 13: live turns also have a tool abort a redirect fires (and renews), so running core tools stop while the run
    // goes on. Each generation's signal is the run's abort combined with it.
    const live = LIVE_JOB_KINDS.has(i.kind);
    let tools = new AbortController();
    let toolSignal = AbortSignal.any([abort.signal, tools.signal]);
    const abortTools = () => { tools.abort(); tools = new AbortController(); toolSignal = AbortSignal.any([abort.signal, tools.signal]); };
    // Phase 14: a brand analysis of codebases gets their secret files denied by exact path too (any case, every platform);
    // decision 1421: so does a brief session.
    const codebases = i.codebases ?? [];
    if (codebases.some(hasUnsafePathChars)) throw new Error(t().errors.codebaseUnsafePath);
    // Decision 781, defence in depth: every route refuses such folders and every job leaves stored ones out with a note, so
    // this never fires; a codebase whose path or real path has glob characters would void its Edit/Write/Read rules.
    for (const c of codebases) if (await codebaseHasGlobChars(c)) throw new Error(t().errors.codebaseGlobChars({ path: c }));
    const secretsScan = (i.kind === 'brand-analysis' || i.kind === 'brief') && codebases.length > 0 ? await codebaseSecrets(codebases) : null;
    // Task 6: the server's data, listed now (an entry created later is on the next run's list). Final review A-M5: listed
    // again before each `claude` process (a run may wait for a Claude account's reset meanwhile).
    // Phase 8a: the workspace's fixed parent of the run's short TMPDIR (the other workspaces' parents are in its deny list).
    let tmpParent: string | undefined;
    const computeServerDeny = async (): Promise<NonNullable<Parameters<typeof buildAgentPolicy>[0]['serverDeny']> | null> => {
      const base = this.deps.isolation ? await this.deps.isolation(i.projectDir) : null;
      if (base?.runTmpParent) tmpParent = base.runTmpParent;
      if (!this.deps.requireSandbox) return base;
      // Final review A-I4: the server user's own Claude Code files, and (A-I2) `/proc` for the file tools. Claude Code's
      // per-user temp root `/tmp/claude-<uid>` is NOT denied: the sandboxed Bash always uses it (decision 2127).
      const own = await serverOwnDeny(home);
      return { dirs: [...(base?.dirs ?? []), ...own.dirs], files: [...(base?.files ?? []), ...own.files], toolDirs: [PROC_DIR] };
    };
    let serverDeny = await computeServerDeny();
    // Task 6: the platform's own TMPDIR is `<dataDir>/tmp`, which the run may not read: the run gets one in its project.
    // Final review A-C1: its own folder (also CLAUDE_CODE_TMPDIR of the `claude` process), removed when the run is over.
    // Measured live (decision 2127): Claude Code 2.1.341 still gives its sandboxed Bash `/tmp/claude-<uid>`, shared by
    // every run of the server (accepted by the user, spec §5).
    const runTmp = this.deps.requireSandbox ? await makeRunTmp(i.projectDir, realDir) : null;
    // Phase 8a (finding 1): `claude` puts its Unix sockets (the sandbox's network bridges) in TMPDIR, and a socket path holds
    // 108 bytes: the project's folder is too long for it, so TMPDIR is a short private `/tmp/ms-<ws hex>/r-<hex>` (not denied
    // to this run: the sockets must be reachable from inside its sandbox). The other workspaces' parents are in its deny
    // list, and this one is in theirs; runs of the same workspace can reach each other's, as `/tmp/claude-<uid>`.
    const shortTmp = runTmp ? await makeShortRunTmp(tmpParent).catch(async (err) => { await removeRunTmp(runTmp, i.projectDir, realDir).catch(() => {}); throw err; }) : null;
    const studioTools = agentToolsFor(i.kind, { reviewTools: this.deps.reviewTools === true, helper: i.appScope?.helper === true });
    const policyFor = (deny: typeof serverDeny) => buildAgentPolicy({
      kind: i.kind, sandbox, projectDir: i.projectDir, ...(realDir !== i.projectDir ? { projectRealDir: realDir } : {}), home, configDir,
      codebases, protectedFiles, protectedDirs, protectedGlobs: logGlobs, sandboxGlobs,
      ...(secretsScan ? { codebaseSecrets: { files: secretsScan.files, dirs: secretsScan.dirs } } : {}),
      brandWebsite: i.brandWebsite === true,
      ...(i.kind === 'video-analysis' ? { readDirs: i.readDirs ?? [] } : {}),
      ...(deny ? { serverDeny: deny } : {}),
      extraDomains: settings.extraAllowedDomains, projectAllowRules: rules,
      mcpTools: mcpOn ? studioTools.map((t) => `mcp__${MCP_SERVER}__${t}`) : [],
      autoApproveSandboxed: autoApproveAtStart,
    });
    let policy = policyFor(serverDeny);
    const filesystemPolicyFor = (deny: typeof serverDeny) => buildAgentFilesystemPolicy({
      kind: i.kind, sandbox, projectDir: i.projectDir, ...(realDir !== i.projectDir ? { projectRealDir: realDir } : {}), home, configDir,
      codebases, protectedFiles, protectedDirs, protectedGlobs: logGlobs, sandboxGlobs,
      ...(secretsScan ? { codebaseSecrets: { files: secretsScan.files, dirs: secretsScan.dirs } } : {}),
      brandWebsite: i.brandWebsite === true,
      ...(i.kind === 'video-analysis' ? { readDirs: i.readDirs ?? [] } : {}),
      ...(deny ? { serverDeny: deny } : {}),
      extraDomains: settings.extraAllowedDomains, projectAllowRules: rules,
      mcpTools: mcpOn ? studioTools.map((t) => `mcp__${MCP_SERVER}__${t}`) : [],
      autoApproveSandboxed: autoApproveAtStart,
    });
    const deniedRoots = (): string[] => (serverDeny ? [...serverDeny.dirs, ...serverDeny.files, ...(serverDeny.toolDirs ?? [])] : []);

    let token: string | null = null;
    let configFile: string | null = null;
    let tokenFile: string | null = null;
    let released = false;
    // Token first (synchronously), then the job's pending approvals (on every call), then the config file.
    const release = async () => {
      const first = !released;
      released = true;
      abort.abort();
      if (first && token) bridge.unregister(token);
      approvals.cancelJob(i.jobId);
      if (first) await Promise.all([configFile, tokenFile].map((f) => (f ? rm(f, { force: true }).catch(() => {}) : undefined)));
      // Final review A-C1: on every call (a cancelled process may still write there before it exits).
      if (runTmp) await removeRunTmp(runTmp, i.projectDir, realDir).catch(() => {});
      if (shortTmp) await removeShortRunTmp(shortTmp).catch(() => {});
    };
    let mcp: Pick<AgentTurnRequest, 'mcpConfigPath' | 'permissionPromptTool'> = {};
    // Final wave P9: without the sandbox the agent can write the workspace settings: they are held for the run and any
    // change is undone (or, if it cannot be, ignored until the user saves them) and reported after it.
    let settingsGuard: (() => Promise<{ changed: boolean; reverted: boolean; holdBroken?: boolean }>) | null = null;
    const releaseSettings = () => (settingsGuard ? settingsGuard().catch(() => null) : Promise.resolve(null));
    const warn = async (text: string) => {
      try {
        if (i.onWarning) await i.onWarning(text);
        else i.onEvent({ kind: 'progress', text });
      } catch { /* a faulty listener must not stop the run */ }
    };
    const list = (xs: string[]) => xs.slice(0, 5).join(', ') + (xs.length > 5 ? ', …' : '');
    // Server phase 4, Task 5: the Claude account of this run (and of each `claude` process after a switch).
    let lease: RunLease | null = null;
    // The job's cancel reaches the run before `start` returns (the caller wires `cancel` only after it).
    const runSignal = i.signal ? AbortSignal.any([abort.signal, i.signal]) : abort.signal;
    const cancelledError = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });
    // Every event of the run reaches the lease: the runner's (forward) and the bridge's (approvals). Without run hooks the
    // bridge gets the caller's sink itself, as before.
    const observed = (e: AgentEvent) => {
      if (lease) lease.observe(e);
      i.onEvent(e);
    };
    try {
      // Before anything is held for the run (settings, bridge token): the lease may wait for an account's reset.
      if (runHooks) {
        lease = await runHooks.begin({
          jobId: i.jobId, kind: i.kind, projectSlug: i.projectSlug, projectDir: i.projectDir, creativeSlug: i.creativeSlug ?? null,
          ...(i.request.resumeSessionId ? { resumeSessionId: i.request.resumeSessionId } : {}),
          actor, signal: runSignal,
          onWaiting: (until) => { void warn(t().jobs.claudeAccountsLimited({ time: clockTime(until) })); },
        });
      }
      // An unreliable hold refuses the run (Ruling AA: translated 409 `settings-hold-broken`); any other guard error is not
      // the run's problem.
      if (!sandbox) {
        settingsGuard = await this.deps.guardSettings?.().catch((e: unknown) => {
          if ((e as { apiCode?: unknown }).apiCode === 'settings-hold-broken') throw e;
          return null;
        }) ?? null;
      }
      if (mcpOn && mcpCommand) {
        token = bridge.register({
          jobId: i.jobId, kind: i.kind, projectSlug: i.projectSlug, projectDir: i.projectDir, creativeSlug: i.creativeSlug ?? null,
          // The same value the policy was built with: `approve` auto-allows only for jobs that really run in the sandbox.
          sandboxed: sandbox,
          // The same value as the policy's autoAllowBashIfSandboxed: a setting turned on later never reaches this job.
          autoApproveAtStart,
          // Final review A-I2: on the server, this run's denied server data. The Read auto-approval keeps Claude Code's real
          // temp root (the routes' default, decision 2127).
          ...(runTmp ? { deniedRoots } : {}),
          emit: runHooks ? observed : i.onEvent, signal: abort.signal, ...(live ? { toolSignal: () => toolSignal } : {}), ...(i.validateComposition ? { validateComposition: i.validateComposition } : {}), ...(i.previewFrames ? { previewFrames: i.previewFrames } : {}),
          ...(i.submitLocalization ? { submitLocalization: i.submitLocalization } : {}),
          ...(i.kind === 'variant-directions' && i.submitVariantDirections ? { submitVariantDirections: i.submitVariantDirections } : {}),
          ...(i.locale ? { locale: i.locale } : {}), ...(i.addNotes ? { addNotes: i.addNotes } : {}),
          ...(i.services ? { services: i.services } : {}),
          ...(i.kind === 'brand-analysis' && codebases.length > 0 ? { codebases } : {}),
          ...((i.kind === 'creative' || i.kind === 'creative-group') && i.appScope ? { appScope: i.appScope } : {}),
          ...(i.kind === 'creative-group' && i.groupTools ? { groupTools: i.groupTools } : {}),
          ...(i.kind === 'brief' && i.briefScope ? { briefScope: i.briefScope } : {}),
          ...(i.kind === 'video-analysis' && i.videoAnalysisScope ? { videoAnalysisScope: i.videoAnalysisScope } : {}),
          ...(i.kind === 'subtitles-translate' && i.subtitleTranslateScope ? { subtitleTranslateScope: i.subtitleTranslateScope } : {}),
        });
        // The paths are recorded before writing, so release() also removes a half-written pair.
        const files = await prepareRunFiles(configDir, i.jobId);
        configFile = files.config;
        tokenFile = files.token;
        const config = {
          mcpServers: {
            [MCP_SERVER]: {
              type: 'stdio', command: mcpCommand[0], args: mcpCommand.slice(1),
              env: { ...this.deps.mcpEnv, MOTION_STUDIO_BRIDGE_URL: bridge.origin!, MOTION_STUDIO_BRIDGE_TOKEN_FILE: files.token, MOTION_STUDIO_TOOLS: studioTools.join(',') },
            },
          },
        };
        // The token travels in a private file (the config folder is denied to the agent), never in argv or env where `ps` shows it.
        await writeFile(files.token, token, { mode: 0o600, flag: 'wx' });
        await writeFile(files.config, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
        mcp = { mcpConfigPath: files.config, permissionPromptTool: `mcp__${MCP_SERVER}__approve` };
      }
      // Every run is metered here, whatever the job: the final usage is held back and re-emitted with per-run values.
      const newTracker = (resumeSessionId: string | undefined) => new UsageTracker({
        // A translation turn is metered with the creative's turns (the usage report has no kind of its own for it).
        // Phase 15: a variant group's directions turn is metered with the creative's turns (the report has no kind for it).
        // Phase 3: so is the coordinator of a group (its runs are part of the group's turn). Decision 1421: a brief session's
        // runs too, with no creative (they are the start of the creative it becomes). A video analysis has its own kind (1468).
        // Task 23: a subtitle translation is metered with the translations of its creative.
        projectDir: i.projectDir, jobId: i.jobId,
        kind: i.kind === 'variant-directions' || i.kind === 'creative-group' || i.kind === 'brief' ? 'creative' : i.kind === 'subtitles-translate' ? 'localize' : i.kind,
        creativeSlug: i.kind === 'brief' ? null : i.creativeSlug ?? null,
        version: i.usage?.version ?? null, attempt: i.usage?.attempt ?? null,
        ...(resumeSessionId ? { resumeSessionId } : {}),
      }, this.usageLedger);
      // One tracker per `claude` process (a switch of account starts another one, metered on its own).
      // A session the chosen account does not hold cannot be resumed: a new session with the original request, after a notice.
      let firstRequest: LaunchInput['request'] = i.request;
      if (lease && i.request.resumeSessionId && lease.resumed === false) {
        await warn(t().jobs.resumedWithoutHistory);
        firstRequest = { prompt: i.request.prompt, ...(i.request.model ? { model: i.request.model } : {}) };
      }
      let tracker = newTracker(firstRequest.resumeSessionId);
      let lastSession: string | undefined;
      // The failed result of a process that hit its account's limit is held back while another account takes over.
      let heldResult: AgentEvent | null = null;
      // The session event carries the job's sandbox decision: a finished turn says "ran in the sandbox" only when it did.
      const forward = (e: AgentEvent) => {
        if (e.kind === 'session') lastSession = e.sessionId;
        if (lease) {
          try { lease.observe(e); } catch { /* observing never stops a run */ }
        }
        const out = tracker.observe(e);
        if (out && out.kind === 'result' && !out.ok && lease?.exhausted()) { heldResult = out; return; }
        if (out) i.onEvent(out.kind === 'session' ? { ...out, sandboxed: sandbox } : out);
      };
      // Protected files with a second name (a hard link) are detached before and after every run, with a warning.
      const detachLinks = async () => {
        const found = await detachProtectedLinks(i.projectDir).catch(() => [] as string[]);
        if (found.length > 0) await warn(t().jobs.protectedLinksDetached({ list: list(found) }));
      };
      await detachLinks();
      // Decision 2066, point 3: agent configuration below the root (a `CLAUDE.md` in an asset folder, a `.claude` in the
      // frames a video analysis runs in) is renamed before the run, with one warning; never read as the agent's own.
      const nestedRel = (ps: string[]) => ps.map((p) => relative(i.projectDir, p).split(sep).join('/')).sort();
      const scanLimit = this.deps.nestedScanLimit ?? NESTED_SCAN_LIMIT;
      const nested = await findNestedAgentConfig(i.projectDir, { limit: scanLimit });
      // Fix round 1: an incomplete scan fails closed; the run does not start.
      if (nested.truncated) throw new Error(t().jobs.nestedAgentConfigScanIncomplete({ limit: scanLimit }));
      const toDisable = await dropCcWrites(nested);
      if (toDisable.length > 0) {
        await neutralizeNestedAgentConfig(toDisable);
        await warn(t().jobs.nestedAgentConfigDisabled({ list: list(nestedRel(toDisable)) }));
      }
      if (secretsScan?.truncated) await warn(t().jobs.codebaseSecretScanTruncated);
      // Under a path with `[ ] * ?` the sandbox cannot pin the record folders (decisions log 141): said once per job,
      // and the logs' history is checked too. Since decision 790 such a root is refused above (GLOB_PATH_CHARS holds these
      // characters), so this stays only for the day the refused set shrinks.
      const weakRoot = roots.some((d) => GLOB_CHARS.test(d));
      if (weakRoot && !this.weakRootWarned.has(i.jobId)) {
        if (this.weakRootWarned.size > 200) this.weakRootWarned.clear();
        this.weakRootWarned.add(i.jobId);
        await warn(t().jobs.workspacePathGlob);
      }
      const tripwire = await armTripwire(i.projectDir, { logs: weakRoot });
      // Phase 8a (finding 2): what `.git` holds before the sandbox's mount points can appear there.
      const gitBefore = sandbox ? await listGitEntries(i.projectDir) : null;
      // Changes made between runs (a leftover process, an edit while the app was closed) are compared against the state the
      // last clean run ended with: the arm must not take a tampered state as its baseline.
      const lastGood = await this.integrity.lastGood(i.projectDir);
      const between = lastGood ? snapshotDiff(i.projectDir, lastGood, tripwire.armed) : [];
      if (lastGood && between.length > 0) {
        await this.integrity.quarantine(i.projectDir, 'between-runs', between, lastGood);
        const detail = t().jobs.protectedFilesChangedBetweenRuns({ list: list(between) });
        await warn(detail);
        throw new ProjectQuarantinedError(detail, between);
      }
      // Decision 1541: a video analysis runs in its frames' folder, so the project is not its working folder (whose reads
      // Claude Code allows without asking): any read outside the frames reaches the permission prompt, which refuses it.
      // Decision 1976: inside the project as the platform reads paths (a Windows project's frames are `C:\…\proj\assets\…`).
      const framesCwd = i.kind === 'video-analysis' ? (i.readDirs ?? []).find((d) => isStrictlyInside(d, i.projectDir, this.deps.pathModule)) : undefined;
      if (i.kind === 'video-analysis' && !framesCwd) throw new Error('a video analysis needs its frames folder inside the project');
      // The sandbox leaves its mount points in the working folder too.
      const framesBefore = sandbox && framesCwd ? await listEntries(framesCwd) : null;
      const projectBefore = sandbox && !framesCwd ? await listWorkingFolder(i.projectDir) : null;
      // A leased run gets its account's variables and none of the server's own Claude credentials.
      // Final review A-M5: every process (the first after a wait for an account, each one after a switch) is checked again:
      // the project must still be usable (not quarantined meanwhile) and the server's data is listed again for its policy.
      // Without a lease the first process starts at once (no wait happened since the checks above): synchronously, so the
      // caller gets its run in the same turn as before.
      let started = false;
      const startProcess = (request: LaunchInput['request']): AgentRun | Promise<AgentRun> => {
        if (!started && !lease) { started = true; return spawn(request); }
        started = true;
        return (async () => {
          await this.integrity.assertUsable(i.projectDir);
          serverDeny = await computeServerDeny();
          policy = policyFor(serverDeny);
          if (runSignal.aborted) throw cancelledError();
          return spawn(request);
        })();
      };
      const spawn = (request: LaunchInput['request']) => {
        const filesystemPolicy = filesystemPolicyFor(serverDeny);
        const executionIsolation = buildAgentExecutionIsolationPolicy(filesystemPolicy, settings.extraAllowedDomains);
        return this.deps.runner.start({
          cwd: framesCwd ?? i.projectDir, ...request,
          addDirs: policy.addDirs, filesystemPolicy, executionIsolation, allowedTools: policy.allowedTools, disallowedTools: policy.disallowedTools,
          ...(policy.settings ? { settings: policy.settings } : {}), ...mcp,
          env: { MCP_TOOL_TIMEOUT: '900000', ...policy.env, ...(runTmp ? { TMPDIR: shortTmp ?? runTmp, CLAUDE_CODE_TMPDIR: runTmp } : {}), ...lease?.env },
          unsetEnv: [
            ...AGENT_UNSET_ENV,
            ...(this.deps.requireSandbox ? Object.keys(process.env).filter((k) => SERVER_ENV_PREFIXES.some((p) => k.startsWith(p))) : []),
            // Ruling T6-A: nor any server-level variable that would route or sign Claude in elsewhere.
            ...(this.deps.runner.accountLease === 'none' ? [...CLAUDE_AUTH_ENV] : lease ? [...CLAUDE_AUTH_ENV, ...claudeRoutingEnv()].filter((k) => !(k in lease!.env)) : []),
          ],
          ...(capabilities ? { capabilities } : {}),
          ...(this.deps.userSettingsOnly ? { settingSources: ['user'] } : {}),
        }, forward);
      };
      // Cancelled while the run waited (or got ready): no `claude` is spawned for it.
      if (runSignal.aborted) throw cancelledError();
      const first = startProcess(firstRequest);
      let run = first instanceof Promise ? await first : first;
      /**
       * Server phase 4, Task 5: a process that failed on its account's limit (or a refused token) is started again on the
       * next account, before the post-run checks: resumed there when its session could be copied, else a new session with
       * the original request after a notice. At most MAX_ACCOUNT_SWITCHES times; then the last failure stands.
       */
      const settle = async (): Promise<AgentRunResult> => {
        let r = await run.done;
        for (let switches = 0; lease && lease.exhausted() && r.status === 'failed' && !runSignal.aborted && switches < MAX_ACCOUNT_SWITCHES; switches++) {
          const old = lease;
          const sessionId = r.sessionId ?? lastSession;
          if (i.kind !== 'console') run.killGroup?.();
          const { record } = await tracker.finish(r.status).catch(() => ({ record: null }));
          tracker = newTracker(undefined);
          let picked: { lease: RunLease; resumed: boolean };
          try {
            picked = await old.next(sessionId);
          } catch (err) {
            old.end({ ...r, usage: record });
            if (heldResult) { try { i.onEvent(heldResult); } catch { /* as above */ } heldResult = null; }
            // Ruling F-B: someone else took the run's lock while it waited for an account: the job ends cancelled, with
            // the message (as a run refused at its start, ruling T8-B).
            if (err instanceof RunLockedError) throw err;
            return runSignal.aborted
              ? { status: 'cancelled', ...(sessionId ? { sessionId } : {}) }
              : { status: 'failed', error: err instanceof Error ? err.message : String(err), ...(sessionId ? { sessionId } : {}) };
          }
          old.end({ ...r, usage: record });
          lease = picked.lease;
          heldResult = null;
          if (runSignal.aborted) { lease.end({ status: 'cancelled' }); return { status: 'cancelled', ...(sessionId ? { sessionId } : {}) }; }
          const { model } = i.request;
          let request: LaunchInput['request'];
          if (picked.resumed && sessionId) {
            request = { prompt: t().jobs.continueAfterAccountSwitch, resumeSessionId: sessionId, ...(model ? { model } : {}) };
          } else {
            await warn(t().jobs.resumedWithoutHistory);
            request = { prompt: i.request.prompt, ...(model ? { model } : {}) };
          }
          tracker = newTracker(request.resumeSessionId);
          run = await startProcess(request);
          r = await run.done;
        }
        if (heldResult) { try { i.onEvent(heldResult); } catch { /* a faulty listener must not lose the outcome */ } heldResult = null; }
        return r;
      };
      const checked = settle().then(async (r) => {
        // Leftover processes are killed before the checks, so nothing can make a link or move a folder after them. Console
        // turns are the exception (decisions log 141): the user's own agent may leave a dev server or preview running on
        // purpose, so their group is left alone; the detach and the tripwire still run.
        if (i.kind !== 'console') run.killGroup?.();
        const settingsCheck = await releaseSettings();
        if (settingsCheck?.changed) await warn(settingsCheck.reverted ? t().jobs.workspaceSettingsReverted : t().jobs.workspaceSettingsNotReverted);
        if (settingsCheck?.holdBroken) await warn(t().jobs.settingsHoldBroken);
        await detachLinks();
        // Phase 8a (finding 2): the sandbox's leftover mount points (new AND empty) go before the checks below see them.
        await removeNewEmptyGitEntries(i.projectDir, gitBefore).catch(() => {});
        if (framesCwd) await removeNewEmptyEntries(framesCwd, framesBefore).catch(() => {});
        else await removeNewEmptyWorkingEntries(i.projectDir, projectBefore).catch(() => {});
        // Decision 2066, point 3: agent configuration that appeared below the root during the run is a tamper. The project is
        // quarantined against the pre-run state and stays so while any nested configuration is there (`nested-config`).
        const after = await findNestedAgentConfig(i.projectDir, { limit: scanLimit });
        // Fix round 1: an incomplete scan fails closed, like the tripwire's own check failure (an agent could hide a file
        // behind many throwaway entries or an unreadable folder).
        if (after.truncated) {
          await this.integrity.quarantine(i.projectDir, 'check-failed', [], tripwire.armed);
          const detail = t().jobs.nestedAgentConfigScanIncomplete({ limit: scanLimit });
          await warn(detail);
          await tracker.finish(r.status).catch(() => {});
          throw new Error(detail);
        }
        const added = await dropCcWrites(after);
        if (added.length > 0) {
          const files = nestedRel(added);
          await this.integrity.quarantine(i.projectDir, 'nested-config', files, tripwire.armed);
          const detail = t().jobs.nestedAgentConfigAdded({ list: list(files) });
          await warn(detail);
          await tracker.finish(r.status).catch(() => {});
          throw new Error(detail);
        }
        // The check fails closed: if it cannot run, the project is quarantined against the pre-run state.
        const tw = await tripwire.check().catch(() => null);
        if (tw === null) {
          await this.integrity.quarantine(i.projectDir, 'check-failed', [], tripwire.armed);
          const detail = t().jobs.integrityCheckFailed;
          await warn(detail);
          await tracker.finish(r.status).catch(() => {});
          throw new Error(detail);
        }
        // A protected config/exec file changed, appeared or vanished (git config/layout/hooks/attributes, .claude,
        // .mcp.json, CLAUDE*.md, .studio/permissions.json) other than by a noted core write: an unambiguous tamper (a move
        // out of the sandbox and back, or a run with the sandbox off). The project is quarantined against the pre-run
        // state (no agent and no git until it matches again) and the job fails before any commit.
        if (tw.tampered.length > 0) {
          await this.integrity.quarantine(i.projectDir, 'tampered', tw.tampered, tripwire.armed);
          const detail = t().jobs.protectedFilesTampered({ list: list(tw.tampered) });
          await warn(detail);
          await tracker.finish(r.status).catch(() => {});
          throw new Error(detail);
        }
        await this.integrity.setLastGood(i.projectDir, tw.snapshot).catch(() => {});
        if (tw.moved.length > 0) await warn(t().jobs.recordFoldersMoved({ list: list(tw.moved) }));
        if (tw.rewritten.length > 0) await warn(t().jobs.logHistoryRewritten({ list: list(tw.rewritten) }));
        const { record, event } = await tracker.finish(r.status);
        if (event) { try { i.onEvent(event); } catch { /* a faulty listener must not lose the outcome */ } }
        return { ...r, usage: record };
      });
      // The last process's record: once, whatever the checks said (`end` ignores a second call).
      const done = checked.then(
        (res) => { lease?.end(res); return res; },
        (err: unknown) => {
          lease?.end(runSignal.aborted || err instanceof RunLockedError ? { status: 'cancelled' } : { status: 'failed', error: err instanceof Error ? err.message : String(err) });
          throw err;
        },
      );
      return {
        done: done.finally(async () => { await releaseSettings(); await release(); }),
        // Revoked before the process is told to stop: it may keep calling the bridge until it exits.
        cancel: () => { void release(); run.cancel(); },
        killGroup: () => run.killGroup?.(),
        // Phase 13: always present, so callers never branch on the runner; a runner without them answers like a closed stream.
        send: (m) => run.send?.(m) ?? Promise.resolve('closed' as const),
        interrupt: () => run.interrupt?.() ?? Promise.resolve('unsupported' as const),
        endInput: () => run.endInput?.(),
        abortTools,
        capabilities: capabilities ?? { liveInput: false, interrupt: false },
      };
    } catch (err) {
      lease?.end(runSignal.aborted ? { status: 'cancelled' } : { status: 'failed', error: err instanceof Error ? err.message : String(err) });
      await releaseSettings();
      await release();
      throw err;
    }
  }
}

/**
 * The secret files and folders of each codebase (findCodebaseSecrets), walked once per real folder and listed under every
 * spelling the job was given (a linked folder and its target), so the exact-path rules hold whichever path the agent uses.
 */
async function codebaseSecrets(codebases: string[]): Promise<{ files: string[]; dirs: string[]; truncated: boolean }> {
  const byReal = new Map<string, Set<string>>();
  for (const c of codebases) {
    const real = await realpath(c).catch(() => c);
    byReal.set(real, (byReal.get(real) ?? new Set([real])).add(c));
  }
  const files = new Set<string>();
  const dirs = new Set<string>();
  let truncated = false;
  for (const [real, names] of byReal) {
    const found = await findCodebaseSecrets(real);
    truncated ||= found.truncated;
    for (const [list, into] of [[found.files, files], [found.dirs, dirs]] as const) {
      for (const p of list) for (const n of names) into.add(join(n, relative(real, p)));
    }
  }
  return { files: [...files], dirs: [...dirs], truncated };
}

/**
 * Claude Code's own bookkeeping, an empty `.claude/.cc-writes/` left in a folder a Bash command `cd`s into (decisions log 259):
 * removed without a warning, never taken for agent configuration (it holds nothing Claude Code loads). The other paths are
 * returned as they are.
 */
async function dropCcWrites(paths: string[]): Promise<string[]> {
  const keep: string[] = [];
  for (const p of paths) {
    if (basename(p) === '.claude' && await isEmptyCcWrites(dirname(p))) await rm(p, { recursive: true, force: true }).catch(() => {});
    else keep.push(p);
  }
  return keep;
}

/**
 * Final review A-I4: what a server run is denied besides the server's data: the server user's own Claude Code files
 * (`~/.claude`, `~/.claude.json`). Listed whether they exist or not (as the sensitive home folders are), each also under its
 * real path. Not Claude Code's `/tmp/claude-<uid>`: its sandboxed Bash needs it (decision 2127).
 */
async function serverOwnDeny(home: string): Promise<{ dirs: string[]; files: string[] }> {
  const spell = async (ps: string[]) => {
    const out = new Set<string>();
    for (const p of ps) {
      out.add(p);
      const real = await realpath(p).catch(() => null);
      if (real) out.add(real);
    }
    return [...out];
  };
  return { dirs: await spell([join(home, '.claude')]), files: await spell([join(home, '.claude.json')]) };
}

/** `p` is a real folder (made when missing), never a link: anything else refuses the run (final review A-C1). */
async function ensurePlainDir(p: string): Promise<void> {
  let st = await lstat(p).catch(() => null);
  if (!st) {
    await mkdir(p).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err; });
    st = await lstat(p);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(t().jobs.runTmpUnsafe({ path: p }));
}

/**
 * Final review A-C1: a new private folder for one run, `<project>/.cache/tmp/run-<random>` (0700). `.cache` and `.cache/tmp`
 * must be real folders (the agent may have made one a link), and the folder must really be inside the project.
 */
export async function makeRunTmp(projectDir: string, realDir: string): Promise<string> {
  const cache = join(projectDir, CACHE_DIR);
  const parent = join(cache, RUN_TMP_DIR);
  await ensurePlainDir(cache);
  await ensurePlainDir(parent);
  const dir = join(parent, `run-${randomBytes(8).toString('hex')}`);
  await mkdir(dir, { mode: 0o700 });
  if (!isStrictlyInside(await realpath(dir), realDir)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(t().jobs.runTmpUnsafe({ path: dir }));
  }
  return dir;
}

/**
 * Phase 8a: a new private folder for one run's short TMPDIR: `<parent>/r-<12 hex>` (0700) under the workspace's fixed
 * parent (made 0700 when missing; a link, a non-folder or a folder of another user there refuses the run), or
 * `/tmp/ms-run-<16 hex>` without a workspace (launcher tests).
 */
export async function makeShortRunTmp(parent?: string): Promise<string> {
  let dir: string;
  if (parent) {
    await mkdir(parent, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err; });
    const st = await lstat(parent);
    if (!isOwnFolder(st)) throw new Error(t().jobs.runTmpUnsafe({ path: parent }));
    if ((st.mode & 0o777) !== 0o700) await chmod(parent, 0o700);
    dir = join(parent, `r-${randomBytes(6).toString('hex')}`);
  } else {
    dir = join('/tmp', `ms-run-${randomBytes(8).toString('hex')}`);
  }
  // Fails if anything is already there (no folder or link of someone else is reused).
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
}

/** Removes a run's short TMPDIR (a link in its place is removed itself, never followed). */
export async function removeShortRunTmp(dir: string): Promise<void> {
  const st = await lstat(dir).catch(() => null);
  if (!st) return;
  await rm(dir, st.isSymbolicLink() ? { force: true } : { recursive: true, force: true });
}

/** Removes a run's folder, only while `.cache` and `.cache/tmp` are still real folders inside the project (no link followed). */
export async function removeRunTmp(dir: string, projectDir: string, realDir: string): Promise<void> {
  const cache = join(projectDir, CACHE_DIR);
  for (const p of [cache, join(cache, RUN_TMP_DIR)]) {
    const st = await lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
  }
  const st = await lstat(dir).catch(() => null);
  if (!st) return;
  if (st.isSymbolicLink()) { await rm(dir, { force: true }); return; }
  if (!isStrictlyInside(await realpath(dir), realDir)) return;
  await rm(dir, { recursive: true, force: true });
}

/** Private paths for one job's MCP config and token file (same base name; the folder is 0700). */
async function prepareRunFiles(configDir: string, jobId: string): Promise<{ config: string; token: string }> {
  const dir = await ensureRunDir(configDir);
  const base = join(dir, `${jobId.replace(/[^A-Za-z0-9-]/g, '_')}-${randomBytes(8).toString('hex')}`);
  return { config: `${base}.mcp.json`, token: `${base}.token` };
}

/** A real folder (not a link) owned by this user. */
const isOwnFolder = (st: Stats) => !st.isSymbolicLink() && st.isDirectory() && (process.getuid === undefined || st.uid === process.getuid());

/** `<configDir>/run`, private (0700): a link, a file or a folder owned by someone else is replaced, never followed nor chmod-ed. */
export async function ensureRunDir(configDir: string): Promise<string> {
  const dir = join(configDir, RUN_DIR);
  await mkdir(configDir, { recursive: true });
  const st = await lstat(dir).catch(() => null);
  if (st && isOwnFolder(st)) {
    if ((st.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
    return dir;
  }
  if (st) await rm(dir, { recursive: true, force: true });
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    // Two jobs preparing at once on a fresh config dir: the other one made it first. Accept it only if it is our own real folder.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const again = await lstat(dir);
    if (!isOwnFolder(again)) throw err;
    if ((again.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  }
  return dir;
}

/** Removes what a crashed run left behind (the running server's `server.json` is kept). Assumes a single running instance per configDir (a second instance booting would delete the first one's live files). The folder is never followed if it was replaced by a link or a file. */
export async function sweepRunDir(configDir: string): Promise<void> {
  const dir = join(configDir, RUN_DIR);
  const st = await lstat(dir).catch(() => null);
  if (!st) return;
  if (!isOwnFolder(st)) { await rm(dir, { recursive: true, force: true }); return; }
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.mcp.json') || name.endsWith('.token')) await rm(join(dir, name), { force: true }).catch(() => {});
  }
}
