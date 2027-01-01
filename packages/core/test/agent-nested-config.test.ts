import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/agent/claude-code-runner.ts';
import { findNestedAgentConfig, isAgentConfigName, NESTED_AGENT_NAMES, NESTED_SCAN_LIMIT, neutralizeNestedAgentConfig } from '../src/agent/nested-config.ts';

const cleanup: string[] = [];
afterEach(async () => { for (const d of cleanup.splice(0)) await rm(d, { recursive: true, force: true }); });
async function project() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-nested è '));
  cleanup.push(dir);
  return dir;
}

describe('findNestedAgentConfig (decision 2066, point 3)', () => {
  it('names Claude and Antigravity configuration entries', () => {
    expect(NESTED_AGENT_NAMES).toEqual(['CLAUDE.md', 'CLAUDE.local.md', '.claude', '.mcp.json', '.agents']);
    expect(isAgentConfigName('claude.MD')).toBe(true);
    expect(isAgentConfigName('CLAUDE.md.disabled')).toBe(false);
    expect(isAgentConfigName('.AGENTS')).toBe(true);
  });

  it('lets through a .claude of folders only in a frames folder, and nothing else there or elsewhere', async () => {
    const dir = await project();
    const frames = join(dir, '.studio', 'cache', 'analysis');
    const other = join(dir, 'creatives', 'c1');
    for (const d of [join(frames, 'hollow'), join(frames, 'file'), join(frames, 'empty-file'), join(frames, 'link'), join(frames, 'deep', 'sub'), other]) await mkdir(join(d, '.claude', 'commands'), { recursive: true });
    await writeFile(join(frames, 'file', '.claude', 'commands', 'x.md'), 'x');
    await writeFile(join(frames, 'empty-file', '.claude', 'settings.json'), '');
    await symlink(dir, join(frames, 'link', '.claude', 'agents'));
    await writeFile(join(frames, 'hollow', 'CLAUDE.md'), '');
    expect([...await findNestedAgentConfig(dir)].sort()).toEqual([
      join(frames, 'deep', 'sub', '.claude'), join(frames, 'empty-file', '.claude'), join(frames, 'file', '.claude'),
      join(frames, 'hollow', 'CLAUDE.md'), join(frames, 'link', '.claude'), join(other, '.claude'),
    ].sort());
  });

  it('finds nested agent config and root Antigravity hooks, but leaves root Claude config to protected-file logic', async () => {
    const dir = await project();
    for (const n of ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json']) await writeFile(join(dir, n), 'root');
    await mkdir(join(dir, '.agents'), { recursive: true });
    await writeFile(join(dir, '.agents', 'hooks.json'), '{"PreToolUse":[]}');
    await mkdir(join(dir, '.claude', 'sub'), { recursive: true });
    await writeFile(join(dir, '.claude', 'sub', 'CLAUDE.md'), 'inside the root .claude: the protected-file logic owns it');
    await mkdir(join(dir, 'assets', '.analysis', 'v1', '.claude'), { recursive: true });
    await writeFile(join(dir, 'assets', 'CLAUDE.md'), 'x');
    await writeFile(join(dir, 'assets', 'CLAUDE.local.md'), 'x');
    await mkdir(join(dir, 'creatives', 'c1'), { recursive: true });
    await writeFile(join(dir, 'creatives', 'c1', '.mcp.json'), '{}');
    await writeFile(join(dir, 'creatives', 'c1', 'notes.md'), 'not config');
    const found = await findNestedAgentConfig(dir);
    expect([...found].sort()).toEqual([
      join(dir, 'assets', '.analysis', 'v1', '.claude'),
      join(dir, 'assets', 'CLAUDE.local.md'),
      join(dir, 'assets', 'CLAUDE.md'),
      join(dir, 'creatives', 'c1', '.mcp.json'),
      join(dir, '.agents'),
    ].sort());
    expect(found.truncated).toBe(false);
  });

  it('skips only the root .git; finds config under node_modules, .cache and a nested .git; does not follow a linked folder', async () => {
    const dir = await project();
    const outside = await project();
    await writeFile(join(outside, 'CLAUDE.md'), 'outside');
    await mkdir(join(dir, '.git', 'x'), { recursive: true });
    await writeFile(join(dir, '.git', 'x', 'CLAUDE.md'), 'root .git: the protected-file snapshot owns it');
    await symlink(outside, join(dir, 'linked'));
    expect([...await findNestedAgentConfig(dir)]).toEqual([]);
    for (const sub of [['assets', 'node_modules', 'x'], ['a', '.cache'], ['a', '.git']]) {
      await mkdir(join(dir, ...sub), { recursive: true });
      await writeFile(join(dir, ...sub, 'CLAUDE.md'), 'x');
    }
    // A link whose own name is a config name is a match itself (it would be loaded through), never followed.
    await symlink(outside, join(dir, 'a', '.claude'));
    expect([...await findNestedAgentConfig(dir)].sort()).toEqual([
      join(dir, 'a', '.cache', 'CLAUDE.md'), join(dir, 'a', '.claude'), join(dir, 'a', '.git', 'CLAUDE.md'), join(dir, 'assets', 'node_modules', 'x', 'CLAUDE.md'),
    ].sort());
  });

  it('stops at the entry limit (200,000 by default) and says so', async () => {
    expect(NESTED_SCAN_LIMIT).toBe(200_000);
    const dir = await project();
    await mkdir(join(dir, 'many'));
    for (let i = 0; i < 20; i++) await writeFile(join(dir, 'many', `f${i}`), '');
    await mkdir(join(dir, 'z'));
    await writeFile(join(dir, 'z', 'CLAUDE.md'), '');
    expect((await findNestedAgentConfig(dir, { limit: 5 })).truncated).toBe(true);
    expect((await findNestedAgentConfig(dir)).truncated).toBe(false);
  });

  it('an unreadable folder makes the scan incomplete (fail closed)', async () => {
    const dir = await project();
    const locked = join(dir, 'locked');
    await mkdir(locked);
    await writeFile(join(locked, 'CLAUDE.md'), 'hidden');
    await chmod(locked, 0o000);
    try { expect((await findNestedAgentConfig(dir)).truncated).toBe(process.getuid?.() === 0 ? false : true); }
    finally { await chmod(locked, 0o700); }
  });
});

describe('neutralizeNestedAgentConfig', () => {
  it('renames each match, including Antigravity workspace configuration, to <name>.disabled', async () => {
    const dir = await project();
    await mkdir(join(dir, 'a', '.claude'), { recursive: true });
    await writeFile(join(dir, 'a', 'CLAUDE.md'), 'new');
    await writeFile(join(dir, 'a', 'CLAUDE.md.disabled'), 'older');
    await mkdir(join(dir, '.agents'), { recursive: true });
    await writeFile(join(dir, '.agents', 'hooks.json'), '{"PreToolUse":[]}');
    const renamed = await neutralizeNestedAgentConfig([join(dir, 'a', 'CLAUDE.md'), join(dir, 'a', '.claude'), join(dir, '.agents')]);
    expect(renamed).toEqual([join(dir, 'a', 'CLAUDE.md.disabled-2'), join(dir, 'a', '.claude.disabled'), join(dir, '.agents.disabled')]);
    expect((await readdir(join(dir, 'a'))).sort()).toEqual(['.claude.disabled', 'CLAUDE.md.disabled', 'CLAUDE.md.disabled-2']);
    expect([...await findNestedAgentConfig(dir)]).toEqual([]);
  });
});

describe('buildClaudeArgs settingSources', () => {
  it('buildClaudeArgs passes --setting-sources when settingSources is set', () => {
    expect(buildClaudeArgs({ cwd: '/x', prompt: 'p' })).not.toContain('--setting-sources');
    const args = buildClaudeArgs({ cwd: '/x', prompt: 'p', settingSources: ['user'] });
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
    const both = buildClaudeArgs({ cwd: '/x', prompt: 'p', settingSources: ['user', 'local'], allowedTools: ['Read'] });
    expect(both[both.indexOf('--setting-sources') + 1]).toBe('user,local');
    // The variadic allow list stays last.
    expect(both.at(-1)).toBe('Read');
  });
});
