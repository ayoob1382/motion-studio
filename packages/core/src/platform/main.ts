import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { LanguageSetting, StorageStatus, WhisperFound } from '@motion-studio/shared';
import { emailSchema, isLocale } from '@motion-studio/shared';
import { claudeCommandFromEnv } from '../agent/claude-code-runner.ts';
import { detectSystemLocales, LanguageController } from '../i18n.ts';
import { startCompositionServer, type CompositionServer } from '../compositions/composition-server.ts';
import { sweepRenderTempDirs } from '../render/render-sweep.ts';
import type { buildServer } from '../server/app.ts';
import { createSharedCoreDeps } from './core-deps.ts';
import { scrubPlatformEnv } from '../secrets/vault.ts';
import { defaultChromeInstaller } from '../server/render-engine-routes.ts';
import { AccountError, Accounts } from './accounts.ts';
import { buildPlatformApp } from './app.ts';
import { ClaudeAccounts } from './claude-accounts.ts';
import { ServerJobGate } from './server-job-gate.ts';
import { AuditLog, retentionDays } from './audit.ts';
import { loadSecretKey } from './crypto.ts';
import { openPlatformDb, type PlatformDb } from './db.ts';
import { DbBackups, ensureBucketMarker, restoreDbIfMissing } from './storage/db-backups.ts';
import { StorageError, type ObjectStore } from './storage/object-store.ts';
import { McpConnections } from './mcp/connections.ts';
import type { S3Config } from './storage/s3-config.ts';
import { S3ObjectStore } from './storage/s3-object-store.ts';
import { StorageService } from './storage/storage-service.ts';
import { purgeTrash } from './server-trash.ts';
import { sweepDownloads } from '../creatives/download-area.ts';
import { sweepDrafts } from '../creatives/drafts.ts';
import { WorkspaceHost } from './workspace-host.ts';
import type { AgentRunner } from '../agent/runner.ts';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
/** The folders of `dataDir` the server fills while it runs (besides `tmp/`), made at start (Task 6, fix round 1). */
const SERVER_FOLDERS = ['storage', 'trash', 'downloads', 'integrity', 'claude-accounts', 'whisper', 'chromium', 'workspaces'];
const LANGUAGE_KEY = 'language';

export interface PlatformServerOptions {
  /** `DATA_DIR`: the platform database, the workspaces, the shared Chrome for Testing. */
  dataDir: string;
  /** `SECRET_KEY`: 32 bytes, as 64 hex characters or base64. */
  secretKey: string;
  /** `PORT`, default 4400. */
  port?: number;
  /** Default `0.0.0.0`. */
  host?: string;
  /** `PLATFORM_ORIGIN`, e.g. `https://studio.example.com`: required unless cookies are insecure. */
  origin?: string;
  /**
   * `PREVIEW_ORIGIN`, e.g. `https://preview.studio.example.com`: the live preview frames' origin, a host of its own that the
   * platform forwards to its composition server. Required with `origin`; with insecure cookies and no value,
   * `http://preview.localhost:<listen port>`.
   */
  previewOrigin?: string;
  /** `MS_DEV_UI_ORIGIN` (development only, e.g. Vite's `http://localhost:5173`): one more origin a live preview may be embedded in. */
  devUiOrigin?: string;
  /** `ADMIN_EMAIL`: while the server has no admin, an admin invite for it is created and its link logged. */
  adminEmail?: string;
  /** `ADMIN_INVITE_REISSUE=1`: while no admin exists, revoke the pending admin invite for `adminEmail` and print a new one. */
  reissueAdminInvite?: boolean;
  /**
   * The production entry's rule: refuse to start when the database has no admin and no live admin invite and `adminEmail`
   * is unset (nobody could ever sign in as an admin). Default off (tests).
   */
  requireAdminEmail?: boolean;
  /** The web build to serve (with the SPA fallback for the UI's paths). */
  webDir?: string;
  /** `PLATFORM_INSECURE_COOKIES=1`: session cookie without `Secure` (local HTTP only). */
  insecureCookies?: boolean;
  /** `PLATFORM_TRUST_PROXY` (see parseTrustProxy). Default off. */
  trustProxy?: string | false;
  /** Default: `MOTION_STUDIO_CLAUDE_COMMAND`, else `claude`. */
  claudeCommand?: string[];
  /** Optional provider-neutral runner override; Claude Code remains the default. */
  agentRunner?: AgentRunner;
  /** Path of the `studio` MCP server (default: the source tree's). */
  mcpServerPath?: string;
  /** The languages the 'system' setting resolves against. Default: detectSystemLocales(). */
  systemLocales?: string[];
  /** Where start-up lines go (the first admin invite). Default `console.log`. */
  log?: (line: string) => void;
  /** `S3_*` (parseS3Env): the bucket the disk is mirrored to. null or absent: storage off. */
  s3?: S3Config | null;
  /** Test seam: an ObjectStore used instead of the one built from `s3` (takes precedence over it). */
  objectStore?: ObjectStore;
  /**
   * Replaces the search for the server's Whisper programs (the administration's and every workspace's). Default: the PATH
   * and the Homebrew folders. The guide's demo server uses it so the capture computer's own programs never show.
   */
  whisperDetect?: () => Promise<WhisperFound[]>;
  /** Test seam: first retry delay of the bucket marker check after a start during a bucket outage (default 5 s). */
  storageRetryBaseMs?: number;
  /** Test seam: how each workspace core is built (default `buildServer`). */
  buildCore?: typeof buildServer;
}

const PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * `PLATFORM_TRUST_PROXY` for Fastify's `trustProxy`: unset, empty, `0` or `false` → off; otherwise a comma-separated list
 * of the reverse proxies' addresses or CIDRs (`127.0.0.1,10.0.0.0/8`; also `loopback`, `linklocal`, `uniquelocal`).
 * `X-Forwarded-For` is then read only from a peer in that list. `true` (anyone) and hop counts are refused: Fastify does not
 * check the peer for a hop count (it ignores it), and trusting anyone would let a direct client forge its address.
 */
export function parseTrustProxy(raw: string | undefined): string | false {
  const v = (raw ?? '').trim();
  if (v === '' || v === '0' || v.toLowerCase() === 'false') return false;
  const items = v.split(',').map((x) => x.trim()).filter(Boolean);
  const valid = items.length > 0 && items.every((item) => {
    if (PROXY_PRESETS.has(item)) return true;
    const [addr, bits, extra] = item.split('/');
    if (extra !== undefined || !addr || !isIP(addr)) return false;
    if (bits === undefined) return true;
    return /^\d+$/.test(bits) && Number(bits) <= (isIP(addr) === 4 ? 32 : 128);
  });
  if (!valid) {
    throw new Error(`PLATFORM_TRUST_PROXY must be a comma-separated list of the reverse proxies' addresses or CIDRs (e.g. 127.0.0.1 or 10.0.0.0/8), or loopback; got "${raw}"`);
  }
  return items.join(',');
}

function readSetting(store: PlatformDb, key: string): unknown {
  const r = store.db.prepare('SELECT value_json FROM server_settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  return r ? JSON.parse(r.value_json) : undefined;
}

function writeSetting(store: PlatformDb, key: string, value: unknown): void {
  store.db.prepare(
    `INSERT INTO server_settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

/**
 * A setting's value as a start error may quote it: without any `user:password@` (a URL's credentials are a secret; the
 * message is logged). Parsed when it parses, else (and for a scheme-less `user:pw@host`) cut by hand up to the last `@`
 * of the authority.
 */
export function withoutUserinfo(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) { u.username = ''; u.password = ''; return u.href; }
  } catch { /* cut by hand below */ }
  // Also when it parses without credentials: `user:pw@host` parses as scheme `user:`. The authority follows `//` when
  // there is one, else it starts the string; everything up to its last `@` goes.
  return raw.replace(/^([^:/?#]*:\/\/)?[^/?#]*@/, '$1');
}

const adminEmailError = (email: string) => new Error(`ADMIN_EMAIL is not a valid email address: "${email}"`);

/** `PLATFORM_ORIGIN`, checked: an http(s) origin, `https:` when cookies are Secure, required unless they are not. Its serialized origin. */
export function checkOrigin(opts: Pick<PlatformServerOptions, 'origin' | 'insecureCookies'>): string | undefined {
  if (opts.origin !== undefined && opts.origin !== '') {
    let u: URL | null = null;
    try { u = new URL(opts.origin); } catch { /* refused below */ }
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin === 'null') {
      throw new Error(`PLATFORM_ORIGIN must be the server's public origin, e.g. https://studio.example.com; got "${withoutUserinfo(opts.origin)}"`);
    }
    if (u.protocol === 'http:' && !opts.insecureCookies) {
      throw new Error(
        `PLATFORM_ORIGIN must be https: when cookies are Secure (browsers do not send a Secure cookie over http:); got "${withoutUserinfo(opts.origin)}". `
        + '(For local HTTP development only: PLATFORM_INSECURE_COOKIES=1.)',
      );
    }
    return u.origin;
  }
  if (!opts.insecureCookies) {
    throw new Error(
      'PLATFORM_ORIGIN is required: set it to the public origin the browser uses (e.g. https://studio.example.com). Without it '
      + 'the origin check falls back to the Host header, which a reverse proxy rewrites, so every sign-in and change would be refused. '
      + '(For local HTTP development only: PLATFORM_INSECURE_COOKIES=1.)',
    );
  }
  return undefined;
}

const PREVIEW_FORM = 'an origin of its own, e.g. https://preview.studio.example.com';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `PREVIEW_ORIGIN` (server phase 6), checked against the platform's origin: an http(s) origin and nothing more, `https:`
 * when cookies are Secure, on another host than `PLATFORM_ORIGIN` (not only another port or scheme) or, without one, than
 * the loopback names the app answers on. Required with `PLATFORM_ORIGIN`. Returns the serialized origin, or null for the
 * default (insecure cookies, no `PLATFORM_ORIGIN`, no value): `http://preview.localhost:<listen port>`.
 */
export function parsePreviewOrigin(raw: string | undefined, o: { origin?: string; insecureCookies?: boolean }): string | null {
  if (raw === undefined || raw === '') {
    if (o.origin) throw new Error(`PREVIEW_ORIGIN is required with PLATFORM_ORIGIN: set it to ${PREVIEW_FORM}`);
    return null;
  }
  let u: URL | null = null;
  try { u = new URL(raw); } catch { /* refused below */ }
  // The origin alone (one trailing `/` tolerated): a path, query, fragment or credentials make it another string.
  const exact = u !== null && (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === raw.replace(/\/$/, '').toLowerCase();
  if (!u || !exact) throw new Error(`PREVIEW_ORIGIN must be ${PREVIEW_FORM}; got "${withoutUserinfo(raw)}"`);
  if (u.protocol === 'http:' && !o.insecureCookies) {
    throw new Error(`PREVIEW_ORIGIN must be https: when cookies are Secure, ${PREVIEW_FORM}; got "${withoutUserinfo(raw)}"`);
  }
  const appHost = o.origin ? new URL(o.origin).hostname : null;
  if (appHost !== null ? u.hostname === appHost : LOOPBACK_HOSTS.has(u.hostname)) {
    throw new Error(`PREVIEW_ORIGIN must be on another host than the app (not only another port or scheme), ${PREVIEW_FORM}; got "${withoutUserinfo(raw)}"`);
  }
  return u.origin;
}

/** `MS_DEV_UI_ORIGIN`: an exact http(s) origin (development only), or undefined. */
function checkDevUiOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  let u: URL | null = null;
  try { u = new URL(raw); } catch { /* refused below */ }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== raw) {
    throw new Error(`MS_DEV_UI_ORIGIN must be the development UI's origin, e.g. http://localhost:5173; got "${withoutUserinfo(raw)}"`);
  }
  return raw;
}

/**
 * Server phase 1: the multi-user platform as a real server. The machine's programs (Git, Claude Code, renderer, FFmpeg,
 * Doctor, the shared Chrome for Testing download, the `studio` MCP command) are built once and shared by every workspace
 * core; the server language is one setting, kept in `server_settings`.
 */
export async function startPlatformServer(
  opts: PlatformServerOptions,
): Promise<{ url: string; port: number; storageStatus(): StorageStatus; close(): Promise<void> }> {
  // The settings arrive in `opts`: the environment's copies (SECRET_KEY above all) go now, before any program is started.
  scrubPlatformEnv();
  const secretKey = loadSecretKey(opts.secretKey);
  const origin = checkOrigin(opts);
  const fixedPreviewOrigin = parsePreviewOrigin(opts.previewOrigin, { ...(origin ? { origin } : {}), insecureCookies: opts.insecureCookies === true });
  const devUiOrigin = checkDevUiOrigin(opts.devUiOrigin);

  const log = opts.log ?? ((line: string) => console.log(line));
  // The bucket the workspaces and the database are mirrored to (spec §12): the test seam first, else the one `S3_*`
  // describes, else none.
  const objectStore = opts.objectStore ?? (opts.s3 ? new S3ObjectStore(opts.s3) : null);
  // Set when the bucket could not be checked at start but the disk has its database: storage is held (nothing written).
  let unverified: unknown = null;
  if (objectStore) {
    // Before the database opens: the bucket must be this server's (else nothing is written to it), and a disk without a
    // database takes the newest backup, so the server never starts blank against a bucket that has one. A bucket that
    // cannot be reached (or refuses the credentials) stops the start only when the disk has no database.
    let marker: 'created' | 'ok' | null = null;
    try { marker = await ensureBucketMarker(objectStore, secretKey); } catch (err) {
      if (!(err instanceof StorageError) || !existsSync(join(opts.dataDir, 'platform.sqlite'))) throw err;
      unverified = err;
      log(`storage: the bucket could not be checked at start (${err.message}); the server runs on this disk's database `
        + 'and writes nothing to the bucket until it can be checked');
    }
    if (marker === 'created') log('storage: the bucket marker (server.json) was created');
    if (marker !== null && (await restoreDbIfMissing(objectStore, opts.dataDir, secretKey)) === 'restored') {
      log('storage: the platform database was restored from the bucket\'s latest backup');
    }
  }
  // Task 6: the server's own temporary files go in `<dataDir>/tmp` (0700), which every agent run is denied (each run gets
  // its own TMPDIR inside its project). Set once the start can no longer fail before the `try`, and put back on close or a
  // failed start, so a test process never keeps a removed folder as its TMPDIR.
  const tmp = join(opts.dataDir, 'tmp');
  const previousTmp = process.env.TMPDIR;
  const restoreTmp = () => {
    if (process.env.TMPDIR !== tmp) return;
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  };
  const store = openPlatformDb(opts.dataDir);
  let host: WorkspaceHost | null = null;
  let storage: StorageService | null = null;
  let purgeTimer: NodeJS.Timeout | null = null;
  let trashTimer: NodeJS.Timeout | null = null;
  let draftsTimer: NodeJS.Timeout | null = null;
  let downloadsTimer: NodeJS.Timeout | null = null;
  let connectionsTimer: NodeJS.Timeout | null = null;
  let unsubscribeLanguage: (() => void) | null = null;
  let app: Awaited<ReturnType<typeof buildPlatformApp>> | null = null;
  // Server phase 6: the live previews' one composition server, shared by every workspace core and started on first use
  // (once the listen port, which the default preview origin names, is known). Closed after the app (and so the cores).
  let listenPort: number | null = null;
  const previewOrigin = () => fixedPreviewOrigin ?? `http://preview.localhost:${listenPort ?? opts.port ?? 4400}`;
  // The origins the UI runs on, which a live preview may be embedded in: PLATFORM_ORIGIN, else the listen origin.
  const uiOrigins = (): readonly string[] => [
    ...(origin ? [origin] : listenPort !== null ? [`http://127.0.0.1:${listenPort}`, `http://localhost:${listenPort}`] : []),
    ...(devUiOrigin ? [devUiOrigin] : []),
  ];
  let composition: Promise<CompositionServer> | null = null;
  let compositionClosed = false;
  const compositionServer = (): Promise<CompositionServer> => {
    if (compositionClosed) return Promise.reject(new Error('closed'));
    composition ??= startCompositionServer({ uiOrigins, publicOrigin: previewOrigin() })
      .then(async (s) => {
        if (compositionClosed) { await s.close().catch(() => {}); throw new Error('closed'); }
        return s;
      })
      .catch((e: unknown) => { if (!compositionClosed) composition = null; throw e; });
    return composition;
  };
  const closeComposition = async () => {
    compositionClosed = true;
    const s = composition;
    composition = null;
    if (s) await (await s.catch(() => null))?.close().catch(() => {});
  };
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    chmodSync(tmp, 0o700);
    process.env.TMPDIR = tmp;
    // Task 6, fix round 1: while it runs the server creates no entry in `dataDir` (an agent run's deny list is taken when
    // it starts): the folders it fills later exist from the start. Only new workspaces and projects appear afterwards.
    for (const d of SERVER_FOLDERS) mkdirSync(join(opts.dataDir, d), { recursive: true, mode: 0o700 });
    // Checked before anything starts; the invite itself is minted only once the server listens (a failed start leaves none).
    if (opts.adminEmail !== undefined && !emailSchema.safeParse(opts.adminEmail).success) throw adminEmailError(opts.adminEmail);
    if (opts.requireAdminEmail && !opts.adminEmail && new Accounts(store, secretKey).needsFirstAdmin()) {
      throw new Error('ADMIN_EMAIL is required until the server has an admin: set it to the first admin\'s address');
    }

    // One language for the whole server (the locale is process-wide): saved in server_settings, applied now, saved again
    // whenever a server admin changes it through a workspace's language route.
    const saved = readSetting(store, LANGUAGE_KEY);
    const setting: LanguageSetting = saved === 'system' || isLocale(saved) ? saved : 'system';
    const language = new LanguageController(setting, opts.systemLocales ?? detectSystemLocales());
    language.apply();
    unsubscribeLanguage = language.onChange((_locale, next) => { writeSetting(store, LANGUAGE_KEY, next); });

    // Retention purge of the audit log: once now, then daily.
    const audit = new AuditLog(store);
    const purge = () => { try { audit.purge(retentionDays(store)); } catch (err) { console.error(err); } };
    purge();
    purgeTimer = setInterval(purge, DAY);
    purgeTimer.unref();
    // Export downloads: removed 24 h after their export, once now, then hourly.
    const sweepDl = () => { void sweepDownloads(opts.dataDir).catch((err) => console.error(err)); };
    sweepDl();
    downloadsTimer = setInterval(sweepDl, HOUR);
    downloadsTimer.unref();
    // Decision 2244: the connectors' ended tokens, connections and unused clients, once now, then hourly.
    const connections = new McpConnections(store, Date.now);
    const sweepConnections = () => { try { connections.sweep(); } catch (err) { console.error(err); } };
    sweepConnections();
    connectionsTimer = setInterval(sweepConnections, HOUR);
    connectionsTimer.unref();

    // Render work folders a killed render left in the OS temp folder.
    void sweepRenderTempDirs().catch(() => {});
    const claudeCommand = opts.claudeCommand ?? claudeCommandFromEnv();
    const shared = await createSharedCoreDeps({
      configDir: opts.dataDir,
      claudeCommand,
      ...(opts.agentRunner ? { agentRunner: opts.agentRunner } : {}),
      ...(opts.mcpServerPath ? { mcpServerPath: opts.mcpServerPath } : {}),
    });
    storage = new StorageService({
      store: objectStore, dataDir: opts.dataDir, git: shared.deps.git, log,
      ...(opts.s3 ? { endpoint: opts.s3.endpoint, bucket: opts.s3.bucket } : {}),
    });
    if (objectStore) {
      // Sealed backups of the database: one now (a bucket never holds workspaces with no backup), then hourly, and one
      // on close after the units' flush. During a start-up outage: from the moment the marker verifies.
      // The plaintext copy before sealing goes in `<dataDir>/tmp`, which every agent run is denied (Task 6, fix round 1).
      const backups = new DbBackups(objectStore, store, secretKey, Date.now, { tempDir: tmp });
      storage.attachBackups(backups);
      const begin = () => { backups.start(); void backups.backupNow().catch(() => {}); };
      if (unverified === null) begin();
      else storage.holdUntilVerified(() => ensureBucketMarker(objectStore, secretKey), unverified, begin, opts.storageRetryBaseMs);
    }
    // The server's Claude accounts, made once (the agent runs of every workspace lease from the same instance). Only the
    // admin screen creates or changes one: no environment variable or file does.
    const mirror = storage;
    const claudeAccounts = new ClaudeAccounts(store, secretKey, opts.dataDir, {
      audit, claudeCommand, onChanged: () => mirror.scheduleBackup(),
    });
    // One queue gate for the server (spec §17): its limits are read from `server_settings` and `workspace_limits` (the
    // starting ones when none is saved: server agent 4, render 2; workspace default agent 2, render 1). Every core waits at
    // its own view of it; the platform's routes change the limits.
    const jobGate = new ServerJobGate({ store, accounts: claudeAccounts, audit });
    host = new WorkspaceHost({
      dataDir: opts.dataDir, store, secretKey, storage, claudeAccounts, jobGate,
      // Phase 5: a review round is recorded only once its copies are in the bucket (when there is one).
      mirror: objectStore ? storage : null,
      baseDeps: {
        ...shared.deps,
        language,
        // One Chrome for Testing for the server, in `<dataDir>/chromium/` (where the shared renderer looks for it).
        chromeInstaller: defaultChromeInstaller(opts.dataDir),
        // What a workspace's usage ledger could not record (a budget missing a billed call) goes to the server's error log.
        logError: (err: unknown) => console.error(err),
        uiOrigins,
        compositionServer,
        ...(opts.whisperDetect ? { whisperDetect: opts.whisperDetect } : {}),
      },
      ...(opts.buildCore ? { build: opts.buildCore } : {}),
    });
    // Server trash, once now, then daily: the deleted projects past 30 days first (their records and rows with their
    // folders), then every folder older than 30 days.
    const projectTrash = host.projectTrash;
    const sweepTrash = () => {
      void projectTrash.purgeExpired().catch((err) => console.error(err))
        .then(() => purgeTrash(opts.dataDir)).catch((err) => console.error(err));
    };
    sweepTrash();
    trashTimer = setInterval(sweepTrash, DAY);
    trashTimer.unref();
    // Remote MCP (spec §5.5): the people's drafts untouched for 14 days, once now, then daily.
    const sweepAllDrafts = () => { void sweepServerDrafts(opts.dataDir).catch((err) => console.error(err)); };
    sweepAllDrafts();
    draftsTimer = setInterval(sweepAllDrafts, DAY);
    draftsTimer.unref();
    app = await buildPlatformApp({
      dataDir: opts.dataDir, secretKey, store, workspaceHost: host, storage, log, claudeAccounts,
      ...(origin ? { origin } : {}),
      ...(opts.insecureCookies ? { insecureCookies: true } : {}),
      ...(opts.webDir ? { webDir: opts.webDir } : {}),
      ...(opts.trustProxy ? { trustProxy: opts.trustProxy } : {}),
      preview: { origin: previewOrigin, server: compositionServer },
      ...(opts.whisperDetect ? { whisper: { detect: opts.whisperDetect } } : {}),
    });
    const url = await app.listen({ port: opts.port ?? 4400, host: opts.host ?? '0.0.0.0' });
    const port = Number(new URL(url).port);
    listenPort = port;
    host.setPlatformPort(port);
    if (!objectStore) {
      log('WARNING: storage is off (no S3_* settings): the workspaces live on this disk only, with no copy in a bucket. '
        + 'Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY and S3_REGION to mirror them.');
    }
    // While no admin exists: an admin invite for ADMIN_EMAIL, minted and printed now that the server answers.
    if (opts.adminEmail) {
      const accounts = new Accounts(store, secretKey);
      let invite: { token: string } | null;
      try {
        invite = accounts.bootstrapAdmin(opts.adminEmail, { reissue: opts.reissueAdminInvite === true });
      } catch (err) {
        throw err instanceof AccountError && err.accountCode === 'email-invalid' ? adminEmailError(opts.adminEmail) : err;
      }
      if (invite) log(`First admin invite: ${origin ?? url}/invite/${invite.token}`);
      else if (!accounts.listUsers().some((u) => u.isAdmin)) {
        log(`An admin invite for ${opts.adminEmail} is still pending: its link was printed at an earlier start. `
          + 'Lost it? Restart once with ADMIN_INVITE_REISSUE=1 to revoke it and print a new one.');
      }
    }
    const running = app;
    const stop = () => {
      if (purgeTimer) clearInterval(purgeTimer);
      if (trashTimer) clearInterval(trashTimer);
      if (draftsTimer) clearInterval(draftsTimer);
      if (downloadsTimer) clearInterval(downloadsTimer);
      if (connectionsTimer) clearInterval(connectionsTimer);
      unsubscribeLanguage?.();
      restoreTmp();
    };
    const storageRef = storage;
    return {
      url, port, storageStatus: () => storageRef.status(),
      close: async () => { stop(); try { await running.close(); } finally { await closeComposition(); } },
    };
  } catch (err) {
    if (purgeTimer) clearInterval(purgeTimer);
    if (trashTimer) clearInterval(trashTimer);
    if (draftsTimer) clearInterval(draftsTimer);
    if (downloadsTimer) clearInterval(downloadsTimer);
    if (connectionsTimer) clearInterval(connectionsTimer);
    unsubscribeLanguage?.();
    restoreTmp();
    // The app closes the store and the host with it; before it exists, they are closed here.
    if (app) await app.close().catch(() => {});
    else {
      await host?.close().catch(() => {});
      storage?.close();
      store.close();
    }
    await closeComposition();
    throw err;
  }
}

/** Remote MCP (spec §5.5): `sweepDrafts` on every project of every workspace (`<dataDir>/workspaces/<id>/projects/<slug>`). */
export async function sweepServerDrafts(dataDir: string, o: { now?: number } = {}): Promise<number> {
  let removed = 0;
  const root = join(dataDir, 'workspaces');
  for (const ws of await readdir(root).catch(() => [] as string[])) {
    const projects = join(root, ws, 'projects');
    if (!(await lstat(projects).catch(() => null))?.isDirectory()) continue;
    for (const slug of await readdir(projects).catch(() => [] as string[])) {
      const dir = join(projects, slug);
      if (!(await lstat(dir).catch(() => null))?.isDirectory()) continue;
      removed += await sweepDrafts(dir, o).catch(() => 0);
    }
  }
  return removed;
}
