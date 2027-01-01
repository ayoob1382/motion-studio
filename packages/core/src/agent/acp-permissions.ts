import type { AcpRequest } from './acp-connection.ts';

export type AcpMcpPermissionIdentity = 'gemini' | 'antigravity';

type PermissionDecision =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

const CANCEL: PermissionDecision = { outcome: { outcome: 'cancelled' } };

/**
 * Approve only a launcher-allowlisted MCP call whose identity is present in
 * provider-specific structured protocol metadata. Titles and display names are
 * deliberately never treated as authority.
 *
 * Antigravity's lazy MCP dispatcher exposes ServerName / ToolName in rawInput.
 * Gemini CLI exposes server_name / tool_name under _meta.gemini-cli.mcp.
 */
export function decideAcpMcpPermission(
  request: AcpRequest,
  expectedSessionId: string,
  allowedServers: ReadonlyMap<string, ReadonlySet<string>>,
  identity: AcpMcpPermissionIdentity,
): PermissionDecision {
  if (request.method !== 'session/request_permission') return CANCEL;
  const params = request.params && typeof request.params === 'object'
    ? request.params as Record<string, unknown>
    : {};
  if (params.sessionId !== expectedSessionId) return CANCEL;

  const call = params.toolCall && typeof params.toolCall === 'object'
    ? params.toolCall as Record<string, unknown>
    : {};
  let serverName: unknown;
  let toolName: unknown;

  if (identity === 'gemini') {
    const meta = call._meta && typeof call._meta === 'object' ? call._meta as Record<string, unknown> : {};
    const provider = meta['gemini-cli'] && typeof meta['gemini-cli'] === 'object'
      ? meta['gemini-cli'] as Record<string, unknown>
      : {};
    const mcp = provider.mcp && typeof provider.mcp === 'object'
      ? provider.mcp as Record<string, unknown>
      : {};
    serverName = mcp.server_name;
    toolName = mcp.tool_name;
  } else {
    const rawInput = call.rawInput && typeof call.rawInput === 'object'
      ? call.rawInput as Record<string, unknown>
      : {};
    serverName = rawInput.ServerName;
    toolName = rawInput.ToolName;
  }

  if (typeof serverName !== 'string' || typeof toolName !== 'string') return CANCEL;
  if (!allowedServers.get(serverName)?.has(toolName)) return CANCEL;

  const options = Array.isArray(params.options) ? params.options as Array<Record<string, unknown>> : [];
  const allowOnce = options.find((option) =>
    option.kind === 'allow_once' && typeof option.optionId === 'string' && option.optionId.length > 0,
  );
  if (!allowOnce || typeof allowOnce.optionId !== 'string') return CANCEL;

  return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
}
