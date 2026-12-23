import { describe, expect, it } from 'vitest';
import { acpPathGlobMatches } from '../src/agent/acp-filesystem.ts';

describe('ACP filesystem path globs', () => {
  it('matches escaped literals and single-level wildcards without crossing separators', () => {
    expect(acpPathGlobMatches('/work/creatives/*/creative.json', '/work/creatives/one/creative.json')).toBe(true);
    expect(acpPathGlobMatches('/work/creatives/*/creative.json', '/work/creatives/a/b/creative.json')).toBe(false);
    expect(acpPathGlobMatches('/work/creatives/one\\[x\\]/creative.json', '/work/creatives/one[x]/creative.json')).toBe(true);
  });

  it('matches recursive wildcards across nested directories', () => {
    expect(acpPathGlobMatches('/work/**/.claude/settings.json', '/work/a/b/.claude/settings.json')).toBe(true);
    expect(acpPathGlobMatches('/work/**/.claude/settings.json', '/work/.claude/settings.json')).toBe(true);
  });
});
