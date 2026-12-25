import type { AgentFilesystemPolicy } from './runner.ts';
import { DEFAULT_ALLOWED_DOMAINS } from './sandbox.ts';

/**
 * Network policy for a future OS-isolated provider runner.
 *
 * Provider API traffic is intentionally unconfigured: no Gemini endpoint is
 * trusted until a pinned CLI version has been observed and its minimum endpoint
 * set has been reviewed. Job traffic is a separate capability and never
 * implicitly includes provider endpoints.
 */
export interface AgentExecutionIsolationPolicy {
  filesystem: AgentFilesystemPolicy;
  network: {
    providerEgress: {
      mode: 'deny-until-configured';
      allowedDomains: [];
    };
    jobEgress:
      | { mode: 'deny'; allowedDomains: [] }
      | { mode: 'allowlist'; allowedDomains: string[] };
  };
}

/**
 * Project the launcher's trusted filesystem and existing sandbox network
 * policy into a provider-neutral isolation contract. This function does not
 * launch processes or grant network access; an OS isolation adapter must
 * enforce every field and fail closed.
 */
export function buildAgentExecutionIsolationPolicy(
  filesystem: AgentFilesystemPolicy,
  extraDomains: string[] = [],
): AgentExecutionIsolationPolicy {
  const jobEgress = filesystem.allowNetwork
    ? {
        mode: 'allowlist' as const,
        allowedDomains: [...new Set([...DEFAULT_ALLOWED_DOMAINS, ...extraDomains])],
      }
    : { mode: 'deny' as const, allowedDomains: [] as [] };

  return {
    filesystem,
    network: {
      providerEgress: { mode: 'deny-until-configured', allowedDomains: [] },
      jobEgress,
    },
  };
}
