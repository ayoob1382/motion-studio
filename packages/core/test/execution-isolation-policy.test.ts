import { describe, expect, it } from 'vitest';
import { buildAgentExecutionIsolationPolicy } from '../src/agent/execution-isolation-policy.ts';
import type { AgentFilesystemPolicy } from '../src/agent/runner.ts';

const filesystem = (allowNetwork: boolean): AgentFilesystemPolicy => ({
  projectRoot: '/work/project',
  readRoots: ['/work/project', '/linked/codebase'],
  writeRoots: allowNetwork ? ['/work/project'] : [],
  denyReadFiles: ['/home/.netrc'],
  denyReadDirs: ['/home/.ssh'],
  denyWriteFiles: ['/work/project/.studio/settings.json'],
  denyWriteDirs: ['/linked/codebase', '/work/project/.studio'],
  denyWriteGlobs: ['/work/project/creatives/*/activity.jsonl'],
  allowNetwork,
});

describe('buildAgentExecutionIsolationPolicy', () => {
  it('keeps provider API egress unconfigured until pinned CLI endpoints are reviewed', () => {
    for (const allowNetwork of [true, false]) {
      const policy = buildAgentExecutionIsolationPolicy(filesystem(allowNetwork));
      expect(policy.network.providerEgress).toEqual({
        mode: 'deny-until-configured',
        allowedDomains: [],
      });
    }
  });

  it('denies job egress for read-only and helper jobs', () => {
    const policy = buildAgentExecutionIsolationPolicy(filesystem(false), ['extra.example']);
    expect(policy.network.jobEgress).toEqual({ mode: 'deny', allowedDomains: [] });
  });

  it('uses the existing explicit sandbox domain allowlist for creative/console jobs only', () => {
    const policy = buildAgentExecutionIsolationPolicy(filesystem(true), ['api.example', 'api.example']);
    expect(policy.network.jobEgress.mode).toBe('allowlist');
    if (policy.network.jobEgress.mode !== 'allowlist') throw new Error('expected allowlist');
    expect(policy.network.jobEgress.allowedDomains).toContain('registry.npmjs.org');
    expect(policy.network.jobEgress.allowedDomains).toContain('api.example');
    expect(policy.network.jobEgress.allowedDomains.filter((domain) => domain === 'api.example')).toHaveLength(1);
    expect(policy.network.jobEgress.allowedDomains).not.toContain('generativelanguage.googleapis.com');
  });

  it('preserves the exact host-generated filesystem policy without widening any root', () => {
    const source = filesystem(true);
    const policy = buildAgentExecutionIsolationPolicy(source);
    expect(policy.filesystem).toBe(source);
    expect(policy.filesystem.readRoots).toEqual(['/work/project', '/linked/codebase']);
    expect(policy.filesystem.writeRoots).toEqual(['/work/project']);
    expect(policy.filesystem.denyWriteGlobs).toEqual(['/work/project/creatives/*/activity.jsonl']);
  });
});
