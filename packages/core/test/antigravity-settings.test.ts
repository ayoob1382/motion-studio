import { describe, expect, it } from 'vitest';
import { buildAntigravityMcpOnlySettings } from '../src/agent/antigravity-settings.ts';

describe('buildAntigravityMcpOnlySettings', () => {
  it('allows only exact Studio MCP tools and denies native host capabilities', () => {
    expect(buildAntigravityMcpOnlySettings(['write_file', 'open_draft', 'approve'])).toEqual({
      enableTerminalSandbox: true,
      toolPermission: 'request-review',
      permissions: {
        allow: ['mcp(studio/approve)', 'mcp(studio/open_draft)', 'mcp(studio/write_file)'],
        ask: [],
        deny: [
          'command(*)',
          'read_file(*)',
          'write_file(*)',
          'read_url(*)',
          'execute_url(*)',
          'download_url(*)',
        ],
      },
    });
  });

  it('rejects an empty tool allowlist', () => {
    expect(() => buildAntigravityMcpOnlySettings([])).toThrow('non-empty Studio tool allowlist');
  });

  it('rejects malformed or wildcard tool names', () => {
    for (const name of ['*', 'mcp(*)', 'open-draft', '../write_file', '']) {
      expect(() => buildAntigravityMcpOnlySettings([name])).toThrow('invalid Studio tool name');
    }
  });

  it('rejects duplicate tools instead of silently broadening or mutating the list', () => {
    expect(() => buildAntigravityMcpOnlySettings(['open_draft', 'open_draft'])).toThrow('duplicate Studio tool names');
  });
});
