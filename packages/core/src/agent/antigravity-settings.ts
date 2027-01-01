/**
 * Per-session Antigravity CLI policy for Motion Studio's restricted Studio mode.
 *
 * File access remains host-mediated through ACP fs/read_text_file and fs/write_text_file,
 * enforced by AcpFilesystemProxy. The terminal and browser capabilities are denied; rendering
 * and composition validation are performed through the launcher-scoped Studio MCP tools.
 */
export interface AntigravitySessionSettings {
  /** Force Request Review instead of Antigravity's account-dependent `auto` default. */
  agentMode: '';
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
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
];

/**
 * Build a least-privilege settings override for one launcher-scoped Studio MCP server.
 *
 * Unlisted MCP tools are not granted here, but ACP permission callbacks and CLI rules
 * are defense in depth only: some ACP versions have reported executing MCP/built-in
 * tools without a permission request. The Studio server's allowlist and ApprovalBroker
 * remain authoritative. This object does not constrain provider API egress.
 */
export function buildAntigravityStudioSettings(tools: readonly string[]): AntigravitySessionSettings {
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error('Antigravity Studio policy requires a non-empty Studio tool allowlist');
  }
  if (tools.some((tool) => typeof tool !== 'string' || !TOOL_NAME.test(tool))) {
    throw new Error('Antigravity Studio policy received an invalid Studio tool name');
  }
  if (new Set(tools).size !== tools.length) {
    throw new Error('Antigravity Studio policy received duplicate Studio tool names');
  }
  const exactTools = [...tools].sort();
  return {
    agentMode: '',
    enableTerminalSandbox: true,
    toolPermission: 'request-review',
    permissions: {
      allow: exactTools.map((tool) => 'mcp(studio/' + tool + ')'),
      ask: [],
      deny: [...DENY_NATIVE],
    },
  };
}
