/**
 * Per-session Antigravity CLI policy for the restricted Motion Studio MCP-only mode.
 *
 * The ACP client deliberately advertises no native filesystem or terminal capability.
 * Composition editing and rendering are performed through Motion Studio's authenticated
 * studio MCP tools, which independently enforce the launcher-generated job allowlist.
 */
export interface AntigravitySessionSettings {
  enableTerminalSandbox: true;
  toolPermission: 'request-review';
  permissions: {
    allow: string[];
    ask: [];
    deny: string[];
  };
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const DENY_NATIVE = [
  'command(*)',
  'read_file(*)',
  'write_file(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
];

/**
 * Build a least-privilege settings override for one launcher-scoped Studio MCP server.
 *
 * Unlisted MCP tools remain in Antigravity's default Ask state; the ACP client must
 * cancel every permission request it cannot independently identify and authorize.
 * This settings object does not constrain the CLI process's own provider API egress.
 */
export function buildAntigravityMcpOnlySettings(tools: readonly string[]): AntigravitySessionSettings {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error('Antigravity MCP-only mode requires a non-empty Studio tool allowlist');
  }
  if (tools.some((tool) => typeof tool !== 'string' || !TOOL_NAME.test(tool))) {
    throw new Error('Antigravity MCP-only mode received an invalid Studio tool name');
  }
  if (new Set(tools).size !== tools.length) {
    throw new Error('Antigravity MCP-only mode received duplicate Studio tool names');
  }
  const exactTools = [...tools].sort();
  return {
    enableTerminalSandbox: true,
    toolPermission: 'request-review',
    permissions: {
      allow: exactTools.map((tool) => 'mcp(studio/' + tool + ')'),
      ask: [],
      deny: [...DENY_NATIVE],
    },
  };
}
