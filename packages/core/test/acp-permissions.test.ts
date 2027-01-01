import { describe, expect, it } from 'vitest';
import type { AcpRequest } from '../src/agent/acp-connection.ts';
import { decideAcpMcpPermission } from '../src/agent/acp-permissions.ts';

const allow = new Map([['studio', new Set(['approve', 'report_progress', 'validate_composition'])]]);
const request = (params: unknown): AcpRequest => ({
  jsonrpc: '2.0', id: 1, method: 'session/request_permission', params,
});

const options = [
  { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny-1', name: 'Reject once', kind: 'reject_once' },
];

describe('decideAcpMcpPermission', () => {
  it('recognizes Gemini MCP identity only in structured provider metadata', () => {
    expect(decideAcpMcpPermission(request({
      sessionId: 'session-1',
      toolCall: { title: 'MCP Tool report_progress', _meta: { 'gemini-cli': { mcp: { server_name: 'studio', tool_name: 'report_progress' } } } },
      options,
    }), 'session-1', allow, 'gemini')).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } });
  });

  it('recognizes Antigravity lazy MCP identity from ServerName and ToolName', () => {
    expect(decideAcpMcpPermission(request({
      sessionId: 'session-1',
      toolCall: {
        title: 'MCP Tool report_progress',
        rawInput: { ServerName: 'studio', ToolName: 'report_progress', Arguments: { message: 'working' } },
      },
      options,
    }), 'session-1', allow, 'antigravity')).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } });
  });

  it('does not trust a spoofed title or generic MCP tool name without structured identity', () => {
    expect(decideAcpMcpPermission(request({
      sessionId: 'session-1',
      toolCall: { title: 'MCP Tool report_progress', name: 'call_mcp_tool', rawInput: { Arguments: {} } },
      options,
    }), 'session-1', allow, 'antigravity')).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('cancels a tool on another server or outside the launcher allowlist', () => {
    for (const rawInput of [
      { ServerName: 'other', ToolName: 'report_progress', Arguments: {} },
      { ServerName: 'studio', ToolName: 'delete_project', Arguments: {} },
    ]) {
      expect(decideAcpMcpPermission(request({ sessionId: 'session-1', toolCall: { rawInput }, options }), 'session-1', allow, 'antigravity'))
        .toEqual({ outcome: { outcome: 'cancelled' } });
    }
  });

  it('cancels mismatched sessions, missing options and malformed permission requests', () => {
    expect(decideAcpMcpPermission(request({
      sessionId: 'other-session',
      toolCall: { rawInput: { ServerName: 'studio', ToolName: 'report_progress' } },
      options,
    }), 'session-1', allow, 'antigravity')).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(decideAcpMcpPermission(request({
      sessionId: 'session-1',
      toolCall: { rawInput: { ServerName: 'studio', ToolName: 'report_progress' } },
      options: [{ optionId: 'deny', kind: 'reject_once' }],
    }), 'session-1', allow, 'antigravity')).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(decideAcpMcpPermission(request(null), 'session-1', allow, 'antigravity'))
      .toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
