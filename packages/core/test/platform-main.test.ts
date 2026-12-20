// @vitest-environment node
/**
 * Server phase 1, Task 9: the platform's real entry point (`startPlatformServer`): the shared core deps built once, the
 * first admin invite, the audit purge, the server language kept in `server_settings`, the start-up refusals (secret key,
 * origin, admin email), `trustProxy`, and the web build's SPA fallback.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { currentLocale, setLocale } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { openPlatformDb } from '../src/platform/db.ts';
import { createRateLimit } from '../src/platform/guards.ts';
import { parseTrustProxy, startPlatformServer, type PlatformServerOptions } from '../src/platform/main.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { buildServer, type ServerDeps } from '../src/server/app.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';

let dir: string;
let secretKey: string;
let logs: string[];
let running: Array<{ close(): Promise<void> }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-main-'));
  secretKey = randomBytes(32).toString('hex');
  logs = [];
  running = [];
});
afterEach(async () => {
  for (const s of running) await s.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

async function start(extra: Partial<PlatformServerOptions> = {}) {
  const s = await startPlatformServer({
    dataDir: dir, secretKey, port: 0, host: '127.0.0.1', insecureCookies: true, adminEmail: 'admin@example.test',
    claudeCommand: [process.execPath, FAKE], systemLocales: [], log: (line) => logs.push(line),
    ...extra,
  });
  running.push(s);
  return s;
}

/** A server admin who is a member of a new workspace, signed in: returns the cookie and the workspace id. */
async function adminWithWorkspace(url: string) {
  const store = openPlatformDb(dir);
  try {
    const acc = new Accounts(store, Buffer.from(secretKey, 'hex'));
    const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
    const { user } = await acc.acceptInvite(token, { name: 'Boss', password: PW });
    const ws = new Workspaces(store, dir).create('A', user.id);
    const res = await fetch(`${url}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: user.email, password: PW }),
    });
    expect(res.status).toBe(200);
    return { cookie: String(res.headers.get('set-cookie')).split(';')[0]!, workspaceId: ws.id };
  } finally {
    store.close();
  }
}

/** A failed login through `url` that claims (X-Forwarded-For) to come from 203.0.113.9: the address its audit row records. */
async function loginFrom(url: string): Promise<string> {
  await fetch(`${url}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong password' }),
  });
  const store = openPlatformDb(dir);
  const row = store.db.prepare(`SELECT ip FROM audit_log WHERE action = 'auth.login_failed' ORDER BY id DESC LIMIT 1`).get() as { ip: string };
  store.close();
  return row.ip;
}

describe('startPlatformServer', () => {
  it('removes the platform\'s secret key and settings from process.env once read, so no program it starts inherits them', async () => {
    const keys = ['SECRET_KEY', 'DATA_DIR', 'ADMIN_EMAIL', 'ADMIN_INVITE_REISSUE', 'PLATFORM_ORIGIN', 'PLATFORM_INSECURE_COOKIES', 'PLATFORM_TRUST_PROXY'];
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = k === 'SECRET_KEY' ? secretKey : `value-${k}`;
    try {
      await start();
      for (const k of keys) expect(process.env[k], k).toBeUndefined();
    } finally {
      for (const k of keys) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
    }
  });

  it('starts on a free port with a temp data dir, logs the first admin invite once (not on the second start), /api/auth/me answers 401, and close() stops it', async () => {
    const s = await start();
    const invites = logs.filter((l) => l.startsWith('First admin invite: '));
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatch(new RegExp(`^First admin invite: ${s.url}/invite/[A-Za-z0-9_-]{43}$`));
    expect((await fetch(`${s.url}/api/auth/me`)).status).toBe(401);
    await s.close();
    await expect(fetch(`${s.url}/api/auth/me`)).rejects.toThrow();

    logs = [];
    const again = await start();
    expect(logs.filter((l) => l.startsWith('First admin invite: '))).toEqual([]);
    expect((await fetch(`${again.url}/api/auth/me`)).status).toBe(401);
  });

  it('mints the invite only once listening: a start on an occupied port leaves none, the next clean start prints one', async () => {
    const blocker = await start({ adminEmail: 'other@example.test' });
    const port = Number(new URL(blocker.url).port);
    logs = [];
    await expect(start({ port })).rejects.toThrow(/EADDRINUSE/);
    expect(logs).toEqual([]);
    await blocker.close();
    await start({ port: 0 });
    expect(logs.filter((l) => l.startsWith('First admin invite: '))).toHaveLength(1);
  });

  it('ADMIN_INVITE_REISSUE: while no admin exists, revokes the pending admin invite and prints a new one', async () => {
    const first = await start();
    const oldLink = logs.find((l) => l.startsWith('First admin invite: '))!;
    const oldToken = oldLink.slice(oldLink.lastIndexOf('/') + 1);
    await first.close();

    logs = [];
    const plain = await start();
    expect(logs.filter((l) => l.startsWith('First admin invite: '))).toEqual([]);
    expect(logs.find((l) => l.includes('still pending'))).toMatch(/ADMIN_INVITE_REISSUE=1/);
    await plain.close();

    logs = [];
    const s = await start({ reissueAdminInvite: true });
    const fresh = logs.filter((l) => l.startsWith('First admin invite: '));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).not.toBe(oldLink);
    expect((await fetch(`${s.url}/api/auth/invite/${oldToken}`)).status).toBeGreaterThanOrEqual(400);
    const newToken = fresh[0]!.slice(fresh[0]!.lastIndexOf('/') + 1);
    expect((await fetch(`${s.url}/api/auth/invite/${newToken}`)).status).toBe(200);
  });

  it('without S3 settings: storage off with a loud start-up warning, and the server works as today', async () => {
    const s = await start();
    expect(logs.filter((l) => /WARNING.*storage is off/i.test(l))).toHaveLength(1);
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const res = await fetch(`${s.url}/api/w/${workspaceId}/projects`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: s.url }, body: JSON.stringify({ name: 'Acme' }),
    });
    expect(res.status, await res.text()).toBeLessThan(300);
    await s.close();
    expect(logs.some((l) => l.includes('flushed on close'))).toBe(false);
  });

  it('with an object store: projects are mirrored to it, a wiped workspace comes back from it, and close flushes', async () => {
    const bucket = new MemoryObjectStore();
    const s = await start({ objectStore: bucket });
    expect(logs.some((l) => /storage is off/i.test(l))).toBe(false);
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const res = await fetch(`${s.url}/api/w/${workspaceId}/projects`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: s.url }, body: JSON.stringify({ name: 'Acme' }),
    });
    expect(res.status, await res.text()).toBeLessThan(300);
    await s.close();
    expect(bucket.keys()).toContain(`workspaces/${workspaceId}/projects/acme/manifest.json`);
    expect(logs.some((l) => /flushed on close, 0 units still pending/.test(l))).toBe(true);

    rmSync(join(dir, 'workspaces', workspaceId), { recursive: true, force: true });
    const again = await start({ objectStore: bucket });
    const login = await fetch(`${again.url}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'boss@example.test', password: PW }),
    });
    const cookie2 = String(login.headers.get('set-cookie')).split(';')[0]!;
    const list = await fetch(`${again.url}/api/w/${workspaceId}/projects`, { headers: { cookie: cookie2 } });
    expect(((await list.json()) as Array<{ slug: string }>).map((p) => p.slug)).toEqual(['acme']);
  });

  it('the daily trash sweep purges the deleted projects past 30 days (record and folder) as it starts', async () => {
    const store = openPlatformDb(dir);
    const folder = join(dir, 'trash', 'ws', '2000-01-01-0000abcd');
    try {
      const acc = new Accounts(store, Buffer.from(secretKey, 'hex'));
      const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
      const { user } = await acc.acceptInvite(token, { name: 'Boss', password: PW });
      const ws = new Workspaces(store, dir).create('A', user.id);
      mkdirSync(join(folder, 'acme'), { recursive: true });
      store.db.prepare('INSERT INTO project_trash (id, workspace_id, slug, name, folder, size_bytes, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('rec-old', ws.id, 'acme', 'Acme', folder, null, user.email, Date.now() - 40 * 86_400_000);
    } finally {
      store.close();
    }
    await start();
    const left = async () => {
      const db = openPlatformDb(dir);
      try { return (db.db.prepare('SELECT COUNT(*) AS n FROM project_trash').get() as { n: number }).n; } finally { db.close(); }
    };
    const until = Date.now() + 5_000;
    while ((await left() > 0 || existsSync(folder)) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(await left()).toBe(0);
    expect(existsSync(folder)).toBe(false);
  });

  it('ADMIN_INVITE_REISSUE does nothing once an admin exists', async () => {
    const s = await start();
    await adminWithWorkspace(s.url);
    await s.close();
    logs = [];
    await start({ reissueAdminInvite: true });
    expect(logs.filter((l) => l.startsWith('First admin invite: '))).toEqual([]);
  });

  it('logs the invite with PLATFORM_ORIGIN when one is configured', async () => {
    await start({ origin: 'https://studio.example.test', previewOrigin: 'https://preview.studio.example.test' });
    expect(logs.find((l) => l.startsWith('First admin invite: '))).toMatch(/^First admin invite: https:\/\/studio\.example\.test\/invite\//);
  });

  it('refuses to start with a SECRET_KEY that is not 32 bytes', async () => {
    await expect(start({ secretKey: 'abcd' })).rejects.toThrow(/SECRET_KEY/);
  });

  it('refuses to start with Secure cookies and no PLATFORM_ORIGIN', async () => {
    await expect(start({ insecureCookies: false })).rejects.toThrow(/PLATFORM_ORIGIN/);
    // With an origin, Secure cookies are fine.
    const s = await start({ insecureCookies: false, origin: 'https://studio.example.test', previewOrigin: 'https://preview.studio.example.test' });
    expect((await fetch(`${s.url}/api/auth/me`)).status).toBe(401);
  });

  it('refuses an http: PLATFORM_ORIGIN when cookies are Secure', async () => {
    await expect(start({ insecureCookies: false, origin: 'http://studio.example.test' })).rejects.toThrow(/PLATFORM_ORIGIN.*https/);
    const s = await start({ insecureCookies: true, origin: 'http://localhost:4400', previewOrigin: 'http://preview.localhost:4400' });
    expect((await fetch(`${s.url}/api/auth/me`)).status).toBe(401);
  });

  it('refuses a malformed PLATFORM_ORIGIN', async () => {
    await expect(start({ origin: 'not a url' })).rejects.toThrow(/PLATFORM_ORIGIN/);
  });

  it('refuses to start with a malformed ADMIN_EMAIL, with a clear error', async () => {
    await expect(start({ adminEmail: 'not-an-email' })).rejects.toThrow(/ADMIN_EMAIL.*not-an-email/);
  });

  it('with requireAdminEmail, refuses to start without ADMIN_EMAIL only while there is no admin and no live admin invite', async () => {
    await expect(start({ adminEmail: undefined, requireAdminEmail: true }))
      .rejects.toThrow(/^ADMIN_EMAIL is required until the server has an admin/);
    // Without the rule (the default) the same start goes on.
    await (await start({ adminEmail: undefined })).close();
    // A live admin invite: the link was printed at an earlier start, so the server starts without ADMIN_EMAIL.
    const store = openPlatformDb(dir);
    const acc = new Accounts(store, Buffer.from(secretKey, 'hex'));
    const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
    store.close();
    await (await start({ adminEmail: undefined, requireAdminEmail: true })).close();
    // An admin: same.
    const store2 = openPlatformDb(dir);
    await new Accounts(store2, Buffer.from(secretKey, 'hex')).acceptInvite(token, { name: 'Boss', password: PW });
    store2.close();
    await (await start({ adminEmail: undefined, requireAdminEmail: true })).close();
  });

  it('uses an explicitly supplied provider-neutral runner for every workspace core without changing the Claude default', async () => {
    const seen: ServerDeps[] = [];
    const runner = {
      accountLease: 'none' as const,
      liveControl: 'none' as const,
      start: () => ({ done: Promise.resolve({ status: 'cancelled' as const }), cancel: () => {} }),
    };
    const s = await start({ agentRunner: runner, buildCore: async (deps) => { seen.push(deps); return buildServer(deps); } });
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const store = openPlatformDb(dir);
    const ws2 = new Workspaces(store, dir).create('B', (new Accounts(store, Buffer.from(secretKey, 'hex'))).listUsers()[0]!.id);
    store.close();
    for (const id of [workspaceId, ws2.id]) {
      const res = await fetch(`${s.url}/api/w/${id}/settings/language`, { headers: { cookie } });
      expect(res.status, await res.text()).toBe(200);
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]?.runner).toBe(runner);
    expect(seen[1]?.runner).toBe(runner);
  });

  it('passes the shared deps once to every workspace core: one runner, git, render, media, sandbox, Chrome installer and language', async () => {
    const seen: ServerDeps[] = [];
    const s = await start({ buildCore: async (deps) => { seen.push(deps); return buildServer(deps); } });
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const store = openPlatformDb(dir);
    const ws2 = new Workspaces(store, dir).create('B', (new Accounts(store, Buffer.from(secretKey, 'hex'))).listUsers()[0]!.id);
    store.close();
    for (const id of [workspaceId, ws2.id]) {
      const res = await fetch(`${s.url}/api/w/${id}/settings/language`, { headers: { cookie } });
      expect(res.status, await res.text()).toBe(200);
    }
    expect(seen).toHaveLength(2);
    const [a, b] = seen as [ServerDeps, ServerDeps];
    for (const k of ['git', 'runner', 'render', 'media', 'sandbox', 'chromeInstaller', 'language', 'mcpCommand'] as const) {
      expect(a[k], k).toBeDefined();
      expect(a[k], k).toBe(b[k]);
    }
    // The doctor is each workspace's own (it names the workspace's assigned Claude accounts), over the one shared doctor.
    expect(a.doctor).toBeDefined();
    expect(a.doctor).not.toBe(b.doctor);
    expect(a.chromeInstaller).not.toBeNull();
  });

  it('keeps the server language in server_settings: a change through the forwarded route survives a restart', async () => {
    setLocale('it');
    const s = await start();
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const res = await fetch(`${s.url}/api/w/${workspaceId}/settings/language`, {
      method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ language: 'en' }),
    });
    expect(res.status, await res.text()).toBe(200);
    expect(currentLocale()).toBe('en');
    await s.close();

    setLocale('it');
    await start();
    expect(currentLocale()).toBe('en');
    const store = openPlatformDb(dir);
    const row = store.db.prepare(`SELECT value_json FROM server_settings WHERE key = 'language'`).get() as { value_json: string };
    store.close();
    expect(JSON.parse(row.value_json)).toBe('en');
  });

  it('trusts X-Forwarded-For only with PLATFORM_TRUST_PROXY', async () => {
    const plain = await start();
    expect(await loginFrom(plain.url)).toBe('127.0.0.1');
    await plain.close();
    const proxied = await start({ trustProxy: '127.0.0.1' });
    expect(await loginFrom(proxied.url)).toBe('203.0.113.9');
  });

  it('takes PLATFORM_TRUST_PROXY as a CIDR, as behind a proxy on a Docker network (phase 8a)', async () => {
    // The deploy sets the proxy network's subnet: the peer must be inside it for X-Forwarded-For to count.
    const otherNet = parseTrustProxy('172.18.0.0/16');
    expect(otherNet).toBe('172.18.0.0/16');
    const outside = await start({ trustProxy: otherNet as string });
    expect(await loginFrom(outside.url)).toBe('127.0.0.1'); // the peer (127.0.0.1) is not in the subnet: header ignored
    await outside.close();
    const inside = await start({ trustProxy: parseTrustProxy('127.0.0.0/8') as string });
    expect(await loginFrom(inside.url)).toBe('203.0.113.9');
  });

  it('serves the web build with an SPA fallback for the UI paths only', async () => {
    const web = join(dir, 'web');
    mkdirSync(web);
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>ms</title>');
    writeFileSync(join(web, 'app.js'), 'console.log(1)');
    const s = await start({ webDir: web });
    const id = '6f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
    for (const path of ['/', `/w/${id}`, `/w/${id}/projects/acme`, '/invite/abc', '/account', '/admin', '/admin/users']) {
      const res = await fetch(`${s.url}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain('<title>ms</title>');
    }
    expect(await (await fetch(`${s.url}/app.js`)).text()).toBe('console.log(1)');
    for (const path of [`/w/${id}/api/bridge/x`, `/w/${id}/api/anything`, '/api/nope', '/elsewhere']) {
      const res = await fetch(`${s.url}${path}`);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type'), path).toMatch(/json/);
    }
    // Not a GET: no index.html either.
    const post = await fetch(`${s.url}/account`, { method: 'POST' });
    expect(post.status).toBe(404);
  });

  it('whisperDetect replaces the Whisper search of the administration and of every workspace', async () => {
    const found = { engine: 'whisper.cpp' as const, program: '/opt/whisper/bin/whisper-cli', version: '1.7.5', model: '', gpu: null, source: 'detected' as const };
    let calls = 0;
    const s = await start({ whisperDetect: async () => { calls++; return [found]; } });
    const { cookie, workspaceId } = await adminWithWorkspace(s.url);
    const get = async (path: string) => {
      const res = await fetch(`${s.url}${path}`, { headers: { cookie, origin: s.url } });
      expect(res.status, path).toBe(200);
      return res.json();
    };
    expect((await get('/api/admin/whisper')).program).toEqual({ path: '/opt/whisper/bin/whisper-cli', version: '1.7.5' });
    let status: { detected: unknown[]; detection: { state: string } } | undefined;
    for (let i = 0; i < 50; i++) {
      status = await get(`/api/w/${workspaceId}/transcription`);
      if (status!.detection.state !== 'running' && status!.detected.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status!.detected).toEqual([expect.objectContaining({ program: '/opt/whisper/bin/whisper-cli' })]);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe('parseTrustProxy', () => {
  it('maps PLATFORM_TRUST_PROXY: unset/0/false off, else a list of proxy addresses and CIDRs', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('0')).toBe(false);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('127.0.0.1, 10.0.0.0/8')).toBe('127.0.0.1,10.0.0.0/8');
    expect(parseTrustProxy('172.18.0.0/16')).toBe('172.18.0.0/16'); // a Docker network's subnet (deploy/README.md)
    expect(parseTrustProxy('loopback,::1,fd00::/8')).toBe('loopback,::1,fd00::/8');
    // Refused: trusting anyone, and hop counts (Fastify cannot check the peer for one, so it ignores it).
    for (const bad of ['true', '1', '2', 'not an address', '10.0.0.0/33', '10.0.0.1/8/2']) {
      expect(() => parseTrustProxy(bad), bad).toThrow(/PLATFORM_TRUST_PROXY/);
    }
  });
});

describe('rate limiter memory', () => {
  it('keeps at most maxEntries windows, evicting the oldest', () => {
    const rl = createRateLimit(() => 1000, { maxEntries: 3 });
    rl('a', 1, 60_000);
    expect(() => rl('a', 1, 60_000)).toThrow();
    for (const k of ['b', 'c', 'd']) rl(k, 1, 60_000);
    expect(rl.size()).toBe(3);
    // 'a' was the oldest: evicted, so it starts a new window.
    expect(() => rl('a', 1, 60_000)).not.toThrow();
    for (let i = 0; i < 10_000; i++) rl(`k${i}`, 5, 60_000);
    expect(rl.size()).toBe(3);
  });
});
