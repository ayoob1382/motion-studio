import { describe, expect, it } from 'vitest';
import { buildAntigravityStudioSettings } from '../src/agent/antigravity-settings.ts';

describe('buildAntigravityStudioSettings', () => {
  it('allows exact Studio MCP tools and denies terminal and browser actions', () => {
    expect(buildAntigravityStudioSettings(['render_version', 'validate_composition', 'report_progress'])).toEqual({
      agentMode: '',
      enableTerminalSandbox: true,
      toolPermission: 'request-review',
      permissions: {
        allow: ['mcp(studio/render_version)', 'mcp(studio/report_progress)', 'mcp(studio/validate_composition)'],
        ask: [],
        deny: [
          'command(*)',
          'read_url(*)',
          'execute_url(*)',
          'download_url(*)',
        ],
      },
    });
  });

  it('rejects an empty tool allowlist', () => {
    expect(() => buildAntigravityStudioSettings([])).toThrow('non-empty Studio tool allowlist');
  });

  it('rejects malformed or wildcard tool names', () => {
    for (const name of ['*', 'mcp(*)', 'open-draft', '../write_file', '']) {
      expect(() => buildAntigravityStudioSettings([name])).toThrow('invalid Studio tool name');
    }
  });

  it('rejects duplicate tools instead of silently broadening or mutating the list', () => {
    expect(() => buildAntigravityStudioSettings(['validate_composition', 'validate_composition'])).toThrow('duplicate Studio tool names');
  });
});
